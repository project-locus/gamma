// © 2025 Matthew Reiner. https://github.com/project-locus/gamma
// EXPERIMENTAL WebGPU backend. A replacement for gamma.js: load one or the other, not both
// Differences from the WebGL2 backend are documented in WEBGPU_BROKEN.md
// Strict mode, scoped to this file (the monolith builds concatenate it with other scripts). Sloppy-mode direct eval makes
// every variable lookup of the generated draw code (see Shader()) dynamic, and every store a runtime call
;(function(){ 'use strict'
// ---- Shared with gamma.js (keep in sync): globals, polyfills, Transform classes ----
const $ = globalThis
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
const imageBitmapOpts = {imageOrientation: 'flipY', premultiplyAlpha: 'premultiply'}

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

const { ceil, log2 } = Math
// GPUBufferUsage / GPUTextureUsage / GPUShaderStage / GPUMapMode values, inlined so that this file can load in browsers without WebGPU
const B_MAP_READ = 1, B_COPY_DST = 8, B_INDEX = 16, B_VERTEX = 32, B_UNIFORM = 64
const T_COPY_SRC = 1, T_COPY_DST = 2, T_BINDING = 4, T_RENDER = 16
const S_VERTEX = 1, S_FRAGMENT = 2

// f32 <-> f16 bit conversion (round to nearest even), for the xxx16F_32F formats
const cvf = new Float32Array(1), cvu = new Uint32Array(cvf.buffer)
const toHalf = f => {
	cvf[0] = f; const x = cvu[0], s = x>>>16&32768, e = x>>>23&255
	let m = x&8388607
	if(e == 255) return s|31744|(m?512:0)
	const E = e-112
	if(E >= 31) return s|31744
	if(E <= 0){
		if(E < -10) return s
		m |= 8388608
		const sh = 14-E, r = m>>>sh, rem = m&((1<<sh)-1), half = 1<<sh-1
		return s|(r + (rem>half||(rem==half&&(r&1))))
	}
	const r = E<<10|m>>>13, rem = m&8191
	return s|(r + (rem>4096||(rem==4096&&(r&1))))
}
const fromHalf = h => {
	const s = h&32768?-1:1, e = h>>10&31, m = h&1023
	return e==0 ? s*m*5.960464477539063e-8 : e==31 ? m ? NaN : s*Infinity : s*(1+m/1024)*2**(e-15)
}

// Bitmaps decoded here record how (see uploadOpts()), so that a later change to Gamma.bitmapOpts doesn't affect them
const toBitmap = val => {
	const premultiply = imageBitmapOpts.premultiplyAlpha == 'premultiply', flipY = imageBitmapOpts.imageOrientation != 'flipY'
	return createImageBitmap(val, imageBitmapOpts).then(b => Object.assign(b, {premultiply, flipY}))
}
const _resolveData = (val, cb, err) => typeof val == 'string' ?
	Gamma.fetch(val).then(a => a.blob()).then(toBitmap).then(cb, err)
	: val instanceof Blob ?
		toBitmap(val).then(cb, err)
		: cb(val)
// Arrays resolve to an array of images, which must all be the same size
const resolveData = (val, cb, err) => {
	if(!Array.isArray(val)) return _resolveData(val, cb, err)
	if(!val.length) return cb([])
	let r = [], w = 0, h = 0, loaded = 0, failed = false
	const tot = val.length, fail = e => { if(!failed) failed = true, err(e) }
	for(let i = 0; i < tot; i++) r.push(null), _resolveData(val[i], v => {
		if(failed) return
		const vw = v.width ?? v.displayWidth, vh = v.height ?? v.displayHeight
		if(!loaded) w = vw, h = vh
		else if(w != vw || h != vh) return fail('Failed to load image: all layers must be the same size')
		r[i] = v
		if(++loaded == tot) cb(r)
	}, fail)
}

// Formats that copyExternalImageToTexture() can write to
const extFormats = new Set(['r8unorm','r16float','r32float','rg8unorm','rg16float','rg32float','rgba8unorm','rgb10a2unorm','rgba16float','rgba32float'])

// GLSL ES 3.00 -> WGSL. Filled in by bundle.js. Loaded on first use of a GLSL shader
const loadGlerse = () => {
	const { define, parse, builtins } = /*#glerse define,parse,builtins*/null, { toWGSL } = /*#wgsl toWGSL*/null
	return { define, parse, builtins, toWGSL }
}
const Gamma = $.Gamma = async (can = document.createElement('canvas'), $ = {}, flags = 15) => {
if(!navigator.gpu) throw 'WebGPU is not supported'
const adapter = await navigator.gpu.requestAdapter({powerPreference: 'high-performance'})
if(!adapter) throw 'No WebGPU adapter available'
const AL = adapter.limits, features = ['float32-filterable', 'float32-blendable', 'rg11b10ufloat-renderable', 'depth32float-stencil8'].filter(f => adapter.features.has(f))
const device = await adapter.requestDevice({ requiredFeatures: features, requiredLimits: {
	maxTextureDimension2D: AL.maxTextureDimension2D,
	maxTextureArrayLayers: AL.maxTextureArrayLayers,
	maxColorAttachments: AL.maxColorAttachments,
	maxColorAttachmentBytesPerSample: AL.maxColorAttachmentBytesPerSample,
	maxSampledTexturesPerShaderStage: min(AL.maxSampledTexturesPerShaderStage, 32),
	maxSamplersPerShaderStage: min(AL.maxSamplersPerShaderStage, 32),
	maxVertexAttributes: AL.maxVertexAttributes,
	maxBufferSize: AL.maxBufferSize,
}})
const queue = device.queue, DL = device.limits, hasF = f => device.features.has(f)
const gpu = can.getContext('webgpu')
if(!gpu) throw 'Could not create a WebGPU canvas context'
const canvasFormat = navigator.gpu.getPreferredCanvasFormat()
$.flags = flags
$.canvas = can
$.backend = 'webgpu'
$.gl = device
gpu.configure({ device, format: canvasFormat, alphaMode: flags&2 ? 'premultiplied' : 'opaque', usage: T_RENDER|T_COPY_DST })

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

// Format descriptors
// g: GPU format, c: shader slot class (0: filterable float, 1: unfilterable float, 2: uint), ch: channels of user data, A: typed array of user data
// p: packing (0: none, 1: expand 3 channels to 4, 2: RGB565, 3: RGB5_A1, 4: RGBA4, 5: f32 -> f16 (+expand if ch==3)), a: alpha filler for expanded formats
// gb: GPU bytes per texel, r: renderable, bl: blendable, noA: target has no (real) alpha channel, dep/sten: depth/stencil aspects, int: integer format
const F32F = hasF('float32-filterable'), F32B = hasF('float32-blendable'), R11 = hasF('rg11b10ufloat-renderable')
const fmt = (g, c, ch, A, p, gb, r=true, bl=c==0, x={}) => Object.assign({g, c, ch, A, p, a: 0, gb, r, bl, noA: false, dep: false, sten: false, int: c==2, ext: extFormats.has(g)}, x)
const U8 = Uint8Array, U16 = Uint16Array, U32 = Uint32Array, F32 = Float32Array
const c32 = F32F ? 0 : 1
$.Formats = {
	R: fmt('r8unorm', 0, 1, U8, 0, 1),
	RG: fmt('rg8unorm', 0, 2, U8, 0, 2),
	RGB: fmt('rgba8unorm', 0, 3, U8, 1, 4, true, true, {a: 255, noA: true}),
	RGBA: fmt('rgba8unorm', 0, 4, U8, 0, 4),
	RGB565: fmt('rgba8unorm', 0, 1, U16, 2, 4, true, true, {noA: true}),
	R11F_G11F_B10F: fmt('rg11b10ufloat', 0, 1, U32, 0, 4, R11, R11),
	RGB5_A1: fmt('rgba8unorm', 0, 1, U16, 3, 4),
	RGB10_A2: fmt('rgb10a2unorm', 0, 1, U32, 0, 4),
	RGBA4: fmt('rgba8unorm', 0, 1, U16, 4, 4),
	RGB9_E5: fmt('rgb9e5ufloat', 0, 1, U32, 0, 4, false, false),
	R8: fmt('r8uint', 2, 1, U8, 0, 1),
	RG8: fmt('rg8uint', 2, 2, U8, 0, 2),
	RGB8: fmt('rgba8uint', 2, 3, U8, 1, 4, true, false, {a: 1, noA: true}),
	RGBA8: fmt('rgba8uint', 2, 4, U8, 0, 4),
	R16: fmt('r16uint', 2, 1, U16, 0, 2),
	RG16: fmt('rg16uint', 2, 2, U16, 0, 4),
	RGB16: fmt('rgba16uint', 2, 3, U16, 1, 8, true, false, {a: 1, noA: true}),
	RGBA16: fmt('rgba16uint', 2, 4, U16, 0, 8),
	R32: fmt('r32uint', 2, 1, U32, 0, 4),
	RG32: fmt('rg32uint', 2, 2, U32, 0, 8),
	RGB32: fmt('rgba32uint', 2, 3, U32, 1, 16, true, false, {a: 1, noA: true}),
	RGBA32: fmt('rgba32uint', 2, 4, U32, 0, 16),
	R16F: fmt('r16float', 0, 1, U16, 0, 2),
	RG16F: fmt('rg16float', 0, 2, U16, 0, 4),
	RGB16F: fmt('rgba16float', 0, 3, U16, 1, 8, true, true, {a: 15360, noA: true}),
	RGBA16F: fmt('rgba16float', 0, 4, U16, 0, 8),
	R16F_32F: fmt('r16float', 0, 1, F32, 5, 2),
	RG16F_32F: fmt('rg16float', 0, 2, F32, 5, 4),
	RGB16F_32F: fmt('rgba16float', 0, 3, F32, 5, 8, true, true, {a: 15360, noA: true}),
	RGBA16F_32F: fmt('rgba16float', 0, 4, F32, 5, 8),
	R32F: fmt('r32float', c32, 1, F32, 0, 4, true, F32B),
	RG32F: fmt('rg32float', c32, 2, F32, 0, 8, true, F32B),
	RGB32F: fmt('rgba32float', c32, 3, F32, 1, 16, true, F32B, {a: 1, noA: true}),
	RGBA32F: fmt('rgba32float', c32, 4, F32, 0, 16, true, F32B),
	DEPTH32F: fmt('depth32float', 1, 1, F32, 0, 4, true, false, {dep: true, ext: false}),
	// Without depth32float-stencil8, depth is stored encoded in a 24-bit buffer (see encDepth())
	DEPTH32F_STENCIL: fmt(hasF('depth32float-stencil8') ? 'depth32float-stencil8' : 'depth24plus-stencil8', 1, 1, F32, 0, 4, true, false, {dep: true, sten: true, enc: !hasF('depth32float-stencil8')}),
	STENCIL: fmt('stencil8', 2, 1, U8, 0, 1, true, false, {sten: true, int: false}),
}
const F_STENCIL = $.Formats.STENCIL, F_RGBA = $.Formats.RGBA
// Depth is stored as 1e-19/w, which is always in [0, 1]. A 24-bit depth buffer (which may be fixed point) can't hold such small values,
// so they are stored as a 24-bit float instead: for non-negative f32 <= 1, the sign bit and the top exponent bit are 0, so bits>>6 is
// (7-bit exponent, 17-bit mantissa), and is monotonic in the value: comparisons are preserved. That code is stored as code/(2^24-1)
const encDepth = d => { cvf[0] = min(max(d, 0), 1); return (cvu[0]+32>>>6)/16777215 }
// Vertex stage of a fullscreen triangle (3 vertices, no buffers)
const FS_VERT = `@vertex fn v(@builtin(vertex_index)i:u32)->@builtin(position)vec4f{return vec4f(f32(i&1u)*4.-1.,f32(i>>1u)*4.-1.,0.,1.);}`
const WGSL_DEPTH = `fn GL_enc(d:f32)->f32{return f32((bitcast<u32>(clamp(d,0.,1.))+32u)>>6u)/16777215.;}
fn GL_dec(x:f32)->f32{return bitcast<f32>(u32(round(clamp(x,0.,1.)*16777215.))<<6u);}
`
const mainFmt = fmt(canvasFormat, 0, 4, U8, 0, 4, true, true, {noA: !(flags&2)})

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

/* ------------------------------------------------------------------------------------------------
 * Command recording
 *
 * Sprites are packed into `arr` exactly like the WebGL2 backend. Unlike WebGL, nothing is sent to the GPU until a submit:
 * each batch (draw()) records a draw command referring to its range [bs, i) of `arr`, and submitNow() uploads the whole
 * range at once before submitting. Uniform values (and the viewport transform) are staged the same way into `ring`
 * ------------------------------------------------------------------------------------------------ */
let arr = new Float32Array(1024), iarr = new Int32Array(arr.buffer), i = 0, bs = 0
let instBuf = device.createBuffer({size: 1<<20, usage: B_VERTEX|B_COPY_DST})
const UA = DL.minUniformBufferOffsetAlignment
// v: changes with the buffer (bind groups that use it). e: changes whenever staged data is no longer valid (submit or new buffer)
const ring = { cap: 1<<16, used: 0, data: new Uint8Array(1<<16), buf: null, v: 0, e: 0 }
ring.buf = device.createBuffer({size: ring.cap, usage: B_UNIFORM|B_COPY_DST})
// gen: id of the current (unsubmitted) command buffer. Resources stamped with .u == gen are referenced by it
let enc = null, pass = null, passT = null, passSerial = 0, gen = 1
// Pass state, to skip redundant calls. pBg0/pBg2: dynamic offsets, pBg0b/pBg2b: the bind groups. pVb0Base: the int offset of
// instance buffer binding (batches after it use firstInstance)
let pSh = null, pPipe = null, pBg0 = -1, pBg0b = null, pBg1 = null, pBg2 = -1, pBg2b = null, pBg3 = null, pVb0 = null, pVb0Base = 0, pVb1 = null, pIb = null, pVp = false
// Instance data below instLo (ints) is already in instBuf (see record())
let instLo = 0
const destroyLater = [], afterSubmit = []
const kill = o => { if(o) o.u === gen ? destroyLater.push(o) : o.destroy() }
const getEnc = () => enc ??= device.createCommandEncoder()
const endPass = () => { if(pass){ pass.end(); pass = passT = null } }
const stage = (src, n) => {
	let o = ring.used
	if(o+n > ring.cap){
		// Full: move to a bigger buffer rather than submit (which would end the render pass). What is staged so far is written
		// to the current one, which commands recorded so far use
		if(o) queue.writeBuffer(ring.buf, 0, ring.data.buffer, 0, o)
		ring.buf.u = gen; kill(ring.buf)
		let c = ring.cap*2; while(c < n) c *= 2
		ring.buf = device.createBuffer({size: ring.cap = c, usage: B_UNIFORM|B_COPY_DST})
		ring.data = new Uint8Array(c); ring.v++; ring.e++
		o = 0
	}
	ring.data.set(src.subarray(0, n), o)
	ring.used = o + (n+UA-1 & -UA)
	return o
}
function submitNow(){
	endPass()
	if(bs){
		if(bs*4 > instBuf.size){ kill(instBuf); instBuf = device.createBuffer({size: (bs*4+65535&-65536)*2, usage: B_VERTEX|B_COPY_DST}) }
		if(bs > instLo) queue.writeBuffer(instBuf, instLo*4, iarr.buffer, instLo*4, (bs-instLo)*4)
	}
	instLo = 0
	if(ring.used) queue.writeBuffer(ring.buf, 0, ring.data.buffer, 0, ring.used)
	if(enc) queue.submit([enc.finish()]), enc = null
	gen++; ring.e++
	if(i > bs) iarr.copyWithin(0, bs, i)
	i -= bs; bs = 0; ring.used = 0
	for(const o of destroyLater) o.destroy()
	destroyLater.length = 0
	if(afterSubmit.length){ const a = afterSubmit.slice(); afterSubmit.length = 0; for(const f of a) f() }
}
const grow = ArrayBuffer.prototype.transfer ?
	by=>{const j=i;if((i=j+by)>iarr.length){iarr=new Int32Array(iarr.buffer.transfer(i*8)),arr=new Float32Array(iarr.buffer)}return j}
	: by=>{const j=i;if((i=j+by)>iarr.length){const oa=iarr;(iarr=new Int32Array(i*2)).set(oa,0);arr=new Float32Array(iarr.buffer)}return j}

/* ------------------------------------------------------------------------------------------------
 * Textures
 * ------------------------------------------------------------------------------------------------ */
let texId = 0
// Shader texture slots. Class 0: filterable float (texture + sampler), 1: unfilterable float (depth, 32F without float32-filterable), 2: uint
// U: slots used by the batch, R: reserved by uniforms
const bound = [[], [], []], U = [0, 0, 0], R = [0, 0, 0], cap = [0, 0, 0], base = [0, 0, 0]
// Changes whenever what bind group 1 would hold may have: a slot's texture, or a texture's GPU texture/view/sampler (see getBg1())
let bindEpoch = 0
const wrapBits = o => (o&8?1:o&16?2:0) | (o&32?4:o&64?8:0)
// Returns the value to pass to the shader for this texture: slot | wrap<<24 (layer<<8 is or'd by the caller), -1 if no slot is free, -2 if the texture is of the wrong kind
const auto = (t, int) => {
	const c = t.f.c
	if((c==2) != int || t.f.sten&&!t.f.dep) return -2
	if(t.src && !t.ld) Tex.load(t)
	let k = t.k
	// Bit 28: encoded depth (see encDepth())
	if(k >= 0 && k < cap[c] && bound[c][k] === t){ U[c] |= 1<<k; return base[c]+k | (c ? wrapBits(t.o)<<24 | (t.f.enc ? 1<<28 : 0) : 0) }
	const free = ~(U[c]|R[c]) & (cap[c] < 32 ? (1<<cap[c])-1 : -1)
	if(!free) return -1
	k = 31-clz32(free&-free)
	const o = bound[c][k]; if(o) o.k = -1
	bound[c][k] = t; t.k = k
	U[c] |= 1<<k; bindEpoch++
	return base[c]+k | (c ? wrapBits(t.o)<<24 | (t.f.enc ? 1<<28 : 0) : 0)
}
const unbind = t => {
	if(t.k >= 0){
		const c = t.f.c
		if(bound[c][t.k] === t){
			if(U[c]>>t.k&1) fl()
			bound[c][t.k] = null; bindEpoch++
		}
		t.k = -1
	}
}
const samplers = new Map()
let smpId = 0
// Filtering per the texture's options. nearest: for textures in unfilterable bindings (see getBg3())
const getSampler = (t, nearest = false) => {
	const m = t.m, o = nearest ? t.o&~135 : t.o
	const aniso = o&128, key = (o&255) | (m>1)<<8 | t.lmin<<9 | t.lmax<<16
	let s = samplers.get(key)
	if(!s){
		const wx = o&8?'repeat':o&16?'mirror-repeat':'clamp-to-edge', wy = o&32?'repeat':o&64?'mirror-repeat':'clamp-to-edge'
		s = device.createSampler({
			addressModeU: wx, addressModeV: wy,
			magFilter: aniso||o&1 ? 'linear' : 'nearest',
			minFilter: aniso||o&2 ? 'linear' : 'nearest',
			mipmapFilter: aniso||(m>1&&o&4) ? 'linear' : 'nearest',
			lodMinClamp: t.lmin, lodMaxClamp: max(t.lmin, t.lmax),
			maxAnisotropy: aniso ? 16 : 1
		})
		s.id = ++smpId
		samplers.set(key, s)
	}
	return nearest ? s : t.smp = s
}
const texUsage = f => T_BINDING|T_COPY_SRC|T_COPY_DST|(f.r?T_RENDER:0)
const createTex = t => {
	const f = t.f
	t.tex = device.createTexture({ size: [t.w, t.h, t.d], format: f.g, mipLevelCount: t.m, usage: texUsage(f) })
	t.view = f.sten&&!f.dep ? null : t.tex.createView({ dimension: '2d-array', aspect: f.dep&&f.sten ? 'depth-only' : 'all' })
	t.vs = null; t.smp = null; bindEpoch++
}
const newIdent = (f, w, h, d, m, o) => ({ tex: null, view: null, vs: null, f, src: null, ld: true, w, h, d, m, o: o&4095, k: -1, id: ++texId, smp: null, lmin: 0, lmax: 32, u: 0, att: 0, s: 0 })
// A view of a single mip/layer, for use as a render target or copy/resolve destination
const tview = (t, l, mip) => {
	if(t._msaa) return t.view
	const vs = t.vs ??= new Map(), key = l*64+mip
	let v = vs.get(key)
	if(!v) vs.set(key, v = t.tex.createView({ dimension: '2d', baseMipLevel: mip, mipLevelCount: 1, baseArrayLayer: l, arrayLayerCount: 1 }))
	return v
}
// Before a queue-level write (writeTexture, copyExternalImageToTexture) to a resource referenced by unsubmitted commands, submit them so that they see the old contents
const beforeQueueWrite = t => { fl(); if(t.u === gen) submitNow() }

// Convert user data to what the GPU format expects
const toGPU = (f, data, n) => {
	const {p, ch} = f
	if(!p) return data
	if(p == 1 || p == 5){
		const C = p == 5 ? U16 : data.constructor, out = new C(n*(ch==3?4:ch))
		if(ch == 3){
			const a = p == 5 ? 15360 : f.a
			for(let i = 0, j = 0; i < n; i++, j += 4){
				out[j] = p == 5 ? toHalf(data[i*3]) : data[i*3]
				out[j+1] = p == 5 ? toHalf(data[i*3+1]) : data[i*3+1]
				out[j+2] = p == 5 ? toHalf(data[i*3+2]) : data[i*3+2]
				out[j+3] = a
			}
		}else for(let i = out.length; i--;) out[i] = toHalf(data[i])
		return out
	}
	const out = new U8(n*4)
	for(let i = 0, j = 0; i < n; i++, j += 4){
		const v = data[i]
		if(p == 2) out[j] = (v>>11&31)*255/31+.5, out[j+1] = (v>>5&63)*255/63+.5, out[j+2] = (v&31)*255/31+.5, out[j+3] = 255
		else if(p == 3) out[j] = (v>>11&31)*255/31+.5, out[j+1] = (v>>6&31)*255/31+.5, out[j+2] = (v>>1&31)*255/31+.5, out[j+3] = v&1?255:0
		else out[j] = (v>>12&15)*17, out[j+1] = (v>>8&15)*17, out[j+2] = (v>>4&15)*17, out[j+3] = (v&15)*17
	}
	return out
}
// Convert data read from the GPU to what the user expects
const fromGPU = (f, data, n) => {
	const {p} = f
	if(f.dep){ for(let i = data.length; i--;) data[i] = 1e-19/data[i]; return data }
	if(!p) return data
	// RGB formats are read as 4 channels
	if(p == 1) return data
	if(p == 5) return F32.from(data, fromHalf)
	const out = new U16(n)
	for(let i = 0, j = 0; i < n; i++, j += 4){
		const r = data[j], g = data[j+1], b = data[j+2], a = data[j+3]
		out[i] = p == 2 ? round(r*31/255)<<11|round(g*63/255)<<5|round(b*31/255)
			: p == 3 ? round(r*31/255)<<11|round(g*31/255)<<6|round(b*31/255)<<1|a>>7
			: round(r/17)<<12|round(g/17)<<8|round(b/17)<<4|round(a/17)
	}
	return out
}
const gpuArray = (f, buf) => {
	const g = f.g
	return f.dep ? new F32(buf) : /32float/.test(g) ? new F32(buf) : /32uint|rgb10a2|rg11b10|rgb9e5/.test(g) ? new U32(buf) : /16/.test(g) ? new U16(buf) : new U8(buf)
}

// Read texels of one texture into a typed array. cb is called (synchronously) to record the copy
const performRead = (f, w, h, d, record) => {
	fl()
	if(f.sten && !f.dep || f.g == 'depth24plus-stencil8') return Promise.reject('Cannot read from this format')
	endPass()
	const bpr = w*f.gb+255&-256, size = bpr*h*d
	const buf = device.createBuffer({size: max(4, size), usage: B_MAP_READ|B_COPY_DST})
	record(getEnc(), {buffer: buf, bytesPerRow: bpr, rowsPerImage: h})
	submitNow()
	return buf.mapAsync(1).then(() => {
		const src = new U8(buf.getMappedRange()), rb = w*f.gb, out = new U8(rb*h*d)
		for(let r = 0; r < h*d; r++) out.set(src.subarray(r*bpr, r*bpr+rb), r*rb)
		buf.unmap(); buf.destroy()
		return fromGPU(f, gpuArray(f, out.buffer), w*h*d)
	})
}

// Mipmap generation (box filter), one render pass per layer per level
const mipMods = new Map()
let mipModule = null, mipLayout = null
const genMips = t => {
	const f = t.f
	if(t.m < 2 || f.int || f.dep || f.sten || !f.r) return
	fl(); endPass()
	mipModule ??= device.createShaderModule({code: `@group(0)@binding(0)var s:texture_2d<f32>;
${FS_VERT}
@fragment fn f(@builtin(position)p:vec4f)->@location(0)vec4f{
let d=vec2i(textureDimensions(s))-1;let c=vec2i(p.xy)*2;
return(textureLoad(s,min(c,d),0)+textureLoad(s,min(c+vec2i(1,0),d),0)+textureLoad(s,min(c+vec2i(0,1),d),0)+textureLoad(s,min(c+vec2i(1,1),d),0))*.25;
}`})
	mipLayout ??= device.createBindGroupLayout({entries: [{binding: 0, visibility: S_FRAGMENT, texture: {sampleType: 'unfilterable-float'}}]})
	let pipe = mipMods.get(f.g)
	if(!pipe) mipMods.set(f.g, pipe = device.createRenderPipeline({
		layout: device.createPipelineLayout({bindGroupLayouts: [mipLayout]}),
		vertex: {module: mipModule, entryPoint: 'v'},
		fragment: {module: mipModule, entryPoint: 'f', targets: [{format: f.g}]},
		primitive: {topology: 'triangle-list'}
	}))
	const e = getEnc()
	for(let l = 0; l < t.d; l++) for(let m = 1; m < t.m; m++){
		const p = e.beginRenderPass({colorAttachments: [{view: tview(t, l, m), loadOp: 'clear', clearValue: [0,0,0,0], storeOp: 'store'}]})
		p.setPipeline(pipe)
		p.setBindGroup(0, device.createBindGroup({layout: mipLayout, entries: [{binding: 0, resource: tview(t, l, m-1)}]}))
		p.draw(3)
		p.end()
	}
	t.u = gen
}

// Upload an image-like source to a texture layer
// Packed unsigned float formats, from values >= 0
// R11F_G11F_B10F: 5-bit exponents with 6/6/5-bit mantissas, the top bits of half floats (rounded)
const ufloat = (v, sh) => v > 0 ? min(toHalf(v)+(1<<sh-1)>>sh, (0x7bff>>sh)) : 0
const packR11G11B10 = (r, g, b) => (ufloat(r, 4) | ufloat(g, 4)<<11 | ufloat(b, 5)<<22)>>>0
// RGB9_E5: 9-bit mantissas sharing a 5-bit exponent (bias 15)
const packRGB9E5 = (r, g, b) => {
	const M = 65408
	r = r > 0 ? min(r, M) : 0; g = g > 0 ? min(g, M) : 0; b = b > 0 ? min(b, M) : 0
	const m = max(r, g, b)
	if(!m) return 0
	let e = max(-16, floor(log2(m))) + 16, d = 2 ** (e-24)
	if(round(m/d) == 512) d *= 2, e++
	return (round(r/d) | round(g/d)<<9 | round(b/d)<<18 | e<<27)>>>0
}
// How to upload an image, from properties of the image if it has them:
//   premultiply  whether the texture gets premultiplied alpha. WebGL uploads ImageBitmaps unchanged, but WebGPU converts from their
//                alpha state, which can't be read: for an ImageBitmap, this is that state
//   flipY        whether to flip the image vertically (textures have WebGL's bottom-up rows)
//   colorSpace   the color space to convert to, 'srgb' (default) or 'display-p3'
// Otherwise as WebGL: ImageBitmaps are taken to be made with Gamma.bitmapOpts (premultiplied and flipped by default), other sources
// are premultiplied and flipped
const uploadOpts = img => {
	const bmp = img instanceof ImageBitmap, cs = img.colorSpace
	return {
		premultiply: !!(img.premultiply ?? (!bmp || imageBitmapOpts.premultiplyAlpha == 'premultiply')),
		flipY: !!(img.flipY ?? (!bmp || imageBitmapOpts.imageOrientation != 'flipY')),
		colorSpace: typeof cs == 'string' ? cs : undefined
	}
}
const pasteExternal = (t, img, x, y, l, mip) => {
	const f = t.f, w = img.width ?? img.displayWidth, h = img.height ?? img.displayHeight, o = uploadOpts(img)
	if(f.ext){
		queue.copyExternalImageToTexture({source: img, flipY: o.flipY}, {texture: t.tex, mipLevel: mip, origin: [x, y, l], premultipliedAlpha: o.premultiply, colorSpace: o.colorSpace}, [w, h])
		// Formats without alpha are stored with 4 channels, and the copy brings the image's alpha: set it back to 1
		if(f.noA) alphaOne(t, x, y, l, mip, w, h)
		return
	}
	const packed = f.g == 'rg11b10ufloat' ? packR11G11B10 : f.g == 'rgb9e5ufloat' ? packRGB9E5 : null
	if(!f.int && !packed){ console.warn('Gamma (WebGPU): cannot upload images to textures of format ' + f.g); return }
	// Other formats: read the pixels through a 2D canvas (unpremultiplied), flipped and premultiplied (packed float formats only) as for copies
	const c = new OffscreenCanvas(w, h), c2 = c.getContext('2d', {colorSpace: o.colorSpace})
	c2.drawImage(img, 0, 0)
	const px = c2.getImageData(0, 0, w, h).data, ch = packed ? 1 : f.ch==3?4:f.ch, out = new f.A(w*h*ch)
	for(let r = 0; r < h; r++){
		const sr = o.flipY ? h-1-r : r
		if(packed) for(let i = 0, j = sr*w*4; i < w; i++, j += 4){ const a = o.premultiply ? px[j+3]/65025 : 1/255; out[r*w+i] = packed(px[j]*a, px[j+1]*a, px[j+2]*a) }
		else for(let i = 0; i < w; i++) for(let k = 0; k < ch; k++) out[(r*w+i)*ch+k] = px[(sr*w+i)*4+k]
	}
	queue.writeTexture({texture: t.tex, mipLevel: mip, origin: [x, y, l]}, out, {bytesPerRow: w*f.gb, rowsPerImage: h}, [w, h, 1])
}

// Writes alpha = 1 to a region of a texture, with an alpha-only draw (copies can't leave channels out)
let alphaModule = null, alphaLayout = null
const alphaPipes = new Map()
const alphaOne = (t, x, y, l, mip, w, h) => {
	const f = t.f, mw = max(1, t.w>>mip), mh = max(1, t.h>>mip)
	w = min(w, mw-x); h = min(h, mh-y)
	if(!f.r || w <= 0 || h <= 0) return
	let p = alphaPipes.get(f.g)
	if(!p){
		alphaModule ??= device.createShaderModule({code: `${FS_VERT}
@fragment fn f()->@location(0)vec4f{return vec4f(0.,0.,0.,1.);}`})
		alphaLayout ??= device.createPipelineLayout({bindGroupLayouts: []})
		alphaPipes.set(f.g, p = device.createRenderPipeline({layout: alphaLayout, vertex: {module: alphaModule, entryPoint: 'v'}, fragment: {module: alphaModule, entryPoint: 'f', targets: [{format: f.g, writeMask: 8}]}, primitive: {topology: 'triangle-list'}}))
	}
	fl(); endPass()
	const pass = getEnc().beginRenderPass({colorAttachments: [{view: tview(t, l, mip), loadOp: 'load', storeOp: 'store'}]})
	pass.setPipeline(p)
	pass.setViewport(x, y, w, h, 0, 1)
	pass.draw(3)
	pass.end()
	t.u = gen
}

// Depth textures can't be written by copies (and only be read whole, encoded ones not at all): pasteData()/readData() go through r32float with a full-screen draw
// The uniform holds (offset x, offset y, encoded, 0)
const dpMods = {}, dpLayouts = {}, dpPipes = new Map()
const dpSetup = (kind, f) => {
	if(!dpMods[kind]){
		const vs = `@group(0)@binding(1)var<uniform>o:vec4i;
${FS_VERT}\n` + WGSL_DEPTH
		dpMods[kind] = device.createShaderModule({code: kind == 'r' ? vs + `@group(0)@binding(0)var s:texture_depth_2d;
@fragment fn f(@builtin(position)p:vec4f)->@location(0)vec4f{let d=textureLoad(s,vec2i(p.xy)+o.xy,0);return vec4f(select(d,GL_dec(d),o.z!=0),0.,0.,0.);}`
			: vs + `@group(0)@binding(0)var s:texture_2d<f32>;
@fragment fn f(@builtin(position)p:vec4f)->@builtin(frag_depth)f32{let d=1e-19/textureLoad(s,vec2i(p.xy)+o.xy,0).x;return select(d,GL_enc(d),o.z!=0);}`})
		dpLayouts[kind] = device.createBindGroupLayout({entries: [
			{binding: 0, visibility: S_FRAGMENT, texture: {sampleType: kind == 'r' ? 'depth' : 'unfilterable-float', viewDimension: '2d'}},
			{binding: 1, visibility: S_FRAGMENT, buffer: {type: 'uniform', hasDynamicOffset: true, minBindingSize: 16}}
		]})
	}
	const key = kind + (kind == 'r' ? '' : f.g)
	let p = dpPipes.get(key)
	if(!p) dpPipes.set(key, p = device.createRenderPipeline({
		layout: device.createPipelineLayout({bindGroupLayouts: [dpLayouts[kind]]}),
		vertex: {module: dpMods[kind], entryPoint: 'v'},
		fragment: {module: dpMods[kind], entryPoint: 'f', targets: kind == 'r' ? [{format: 'r32float'}] : []},
		primitive: {topology: 'triangle-list'},
		depthStencil: kind == 'r' ? undefined : {format: f.g, depthWriteEnabled: true, depthCompare: 'always', stencilWriteMask: 0}
	}))
	return p
}
const stageI4 = (a, b, c) => {
	const ob = new Int32Array([a, b, c, 0])
	for(;;){ const g0 = gen, off = stage(new Uint8Array(ob.buffer), 16); if(g0 === gen) return off }
}
// t: texture identity or surface. Data is given as the user sees it (distances), and stored as 1e-19/x, encoded if needed
const depthWrite = (t, data, x, y, l, w, h, d, mip) => {
	const f = t.f, mw = max(1, t.w>>mip), mh = max(1, t.h>>mip), cw = min(w, mw-x), ch = min(h, mh-y)
	d = min(d, t.d-l)
	if(cw <= 0 || ch <= 0 || d <= 0) return
	fl(); endPass()
	const tmp = device.createTexture({size: [w, h, d], format: 'r32float', usage: T_BINDING|T_COPY_DST})
	queue.writeTexture({texture: tmp}, data instanceof F32 ? data : new F32(data), {bytesPerRow: w*4, rowsPerImage: h}, [w, h, d])
	const pipe = dpSetup('w', f), off = stageI4(-x, -y, +!!f.enc), e = getEnc()
	for(let k = 0; k < d; k++){
		const p = e.beginRenderPass({colorAttachments: [], depthStencilAttachment: Object.assign({view: tview(t, l+k, mip), depthLoadOp: 'load', depthStoreOp: 'store'}, f.sten ? {stencilLoadOp: 'load', stencilStoreOp: 'store'} : {})})
		p.setPipeline(pipe)
		p.setBindGroup(0, device.createBindGroup({layout: dpLayouts.w, entries: [{binding: 0, resource: tmp.createView({dimension: '2d', baseArrayLayer: k, arrayLayerCount: 1})}, {binding: 1, resource: {buffer: ring.buf, size: 16}}]}), [off])
		p.setViewport(x, y, cw, ch, 0, 1)
		p.draw(3)
		p.end()
	}
	t.u = tmp.u = gen; destroyLater.push(tmp)
}
// Resolves to the values as the user sees them (distances)
const depthRead = (t, x, y, l, w, h, d, mip) => {
	const f = t.f, surf = !!t._msaa
	if(surf && t.msaa > 1) return Promise.reject('Cannot read from a multisampled surface')
	fl(); endPass()
	const tmp = device.createTexture({size: [w, h, d], format: 'r32float', usage: T_RENDER|T_COPY_SRC})
	const pipe = dpSetup('r', f), off = stageI4(x, y, +!!f.enc)
	return performRead({g: 'r32float', gb: 4, dep: true, sten: false}, w, h, d, (e, dst) => {
		for(let k = 0; k < d; k++){
			const src = t.tex.createView({dimension: '2d', aspect: f.sten ? 'depth-only' : 'all', baseMipLevel: mip, mipLevelCount: 1, baseArrayLayer: l+k, arrayLayerCount: 1})
			const p = e.beginRenderPass({colorAttachments: [{view: tmp.createView({dimension: '2d', baseArrayLayer: k, arrayLayerCount: 1}), loadOp: 'clear', clearValue: [0, 0, 0, 0], storeOp: 'store'}]})
			p.setPipeline(pipe)
			p.setBindGroup(0, device.createBindGroup({layout: dpLayouts.r, entries: [{binding: 0, resource: src}, {binding: 1, resource: {buffer: ring.buf, size: 16}}]}), [off])
			p.draw(3)
			p.end()
		}
		e.copyTextureToBuffer({texture: tmp}, dst, [w, h, d])
		t.u = tmp.u = gen; destroyLater.push(tmp)
	})
}

// Copy a region of an integer or depth surface (sample 0 if multisampled) into a texture with a full-screen draw. Stencil is not copied
const scPipes = new Map(), scLayouts = new Map()
let scMods = null
const sampleCopy = (s, t, x, y, l, mip, srcX, srcY, cw, ch) => {
	const f = t.f, ms = s.msaa > 1, kind = f.int ? 'u' : 'd'
	if(!scMods){
		const vs = `@group(0)@binding(1)var<uniform>o:vec4i;
${FS_VERT}\n`
		scMods = {}
		for(const m of [0, 1]){
			scMods['u'+m] = device.createShaderModule({code: vs + `@group(0)@binding(0)var s:texture${m ? '_multisampled' : ''}_2d<u32>;
@fragment fn f(@builtin(position)p:vec4f)->@location(0)vec4u{return textureLoad(s,vec2i(p.xy)+o.xy,0);}`})
			scMods['d'+m] = device.createShaderModule({code: vs + `@group(0)@binding(0)var s:texture_depth${m ? '_multisampled' : ''}_2d;
@fragment fn f(@builtin(position)p:vec4f)->@builtin(frag_depth)f32{return textureLoad(s,vec2i(p.xy)+o.xy,0);}`})
		}
	}
	const lk = kind + +ms
	let L = scLayouts.get(lk)
	if(!L) scLayouts.set(lk, L = device.createBindGroupLayout({entries: [
		{binding: 0, visibility: S_FRAGMENT, texture: {sampleType: f.int ? 'uint' : 'depth', viewDimension: '2d', multisampled: ms}},
		{binding: 1, visibility: S_FRAGMENT, buffer: {type: 'uniform', hasDynamicOffset: true, minBindingSize: 16}}
	]}))
	let pipe = scPipes.get(lk + f.g)
	if(!pipe) scPipes.set(lk + f.g, pipe = device.createRenderPipeline({
		layout: device.createPipelineLayout({bindGroupLayouts: [L]}),
		vertex: {module: scMods[lk], entryPoint: 'v'},
		fragment: {module: scMods[lk], entryPoint: 'f', targets: f.int ? [{format: f.g}] : []},
		primitive: {topology: 'triangle-list'},
		depthStencil: f.int ? undefined : {format: f.g, depthWriteEnabled: true, depthCompare: 'always', stencilWriteMask: 0}
	}))
	const ob = new Int32Array([srcX-x, srcY-y, 0, 0])
	let off
	for(;;){ const g0 = gen; off = stage(new Uint8Array(ob.buffer), 16); if(g0 === gen) break }
	const view = tview(t, l, mip)
	const p = getEnc().beginRenderPass(f.int
		? {colorAttachments: [{view, loadOp: 'load', storeOp: 'store'}]}
		: {colorAttachments: [], depthStencilAttachment: Object.assign({view, depthLoadOp: 'load', depthStoreOp: 'store'}, f.sten ? {stencilLoadOp: 'load', stencilStoreOp: 'store'} : {})})
	p.setPipeline(pipe)
	p.setBindGroup(0, device.createBindGroup({layout: L, entries: [{binding: 0, resource: s.bview}, {binding: 1, resource: {buffer: ring.buf, size: 16}}]}), [off])
	p.setViewport(x, y, cw, ch, 0, 1)
	p.draw(3)
	p.end()
	s.u = t.u = gen
}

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
	get usable(){ return this.t.src ? (this.t.ld || Tex.load(this.t), false) : true }
	get then(){ return this.t.src ? this.#then : null }
	load(){ if(!this.t.ld) Tex.load(this.t) }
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
		if(!t.ld) Tex.load(t)
		t.src.push(i => {
			i.x = ox+x/t.w
			i.y = oy+oh-(y+h)/t.h
			i.w = w/t.w; i.h = h/t.h
		}, undefined, i)
		return i
	}
	layer(l = this.l){ return new Tex(this.t, this.x, this.y, this.w, this.h, l) }
	#then(r, j){
		if(typeof r != 'function') r = e=>{}
		if(!this.t.src) return void r(this)
		if(!this.t.ld) Tex.load(this.t)
		if(this.t.src) this.t.src.push(r, j, this)
		else r(this)
	}
	static load(t){
		let src = t.src, loaded = 0
		t.src = []; t.ld = true
		let w = 0, h = 0
		const done = () => {
			const cbs = t.src; t.src = null
			for(let i = 0; i < cbs.length; i += 3) cbs[i](cbs[i+2])
		}
		const reject = () => {
			if(loaded < 0) return
			loaded = -1
			t.m = 1; t.w = t.h = 1
			createTex(t)
			const cbs = t.src; t.src = null
			for(let i = 1; i < cbs.length; i+=3) cbs[i]?.(cbs[i+1])
		}
		if(!src.length) return reject()
		for(let i = 0; i < src.length; i++) resolveData(src[i], data => {
			if(loaded < 0) return
			const dw = data.width ?? data.displayWidth, dh = data.height ?? data.displayHeight
			if(!loaded) w = dw, h = dh
			else if(w != dw || h != dh)
				return reject('Failed to load image: all layers must be the same size')
			src[i] = data
			if(++loaded < src.length) return
			t.w = w; t.h = h
			t.m = min(t.m, floor(log2(max(w, h)))+1)
			createTex(t)
			for(let l = 0; l < loaded; l++) pasteExternal(t, src[l], 0, 0, l, 0)
			genMips(t)
			done()
		}, reject)
	}
	paste(tex, x=0, y=0, l=0, dstMip=0, srcX=0, srcY=0, srcL=0, srcW=0, srcH=0, srcD=0, srcMip=0){
		const {t} = this
		if(t.src) return null
		if(!t.tex) return this
		if(tex._msaa){
			// Surface: srcL is the width and srcW the height for this overload
			const s = tex
			if(s.f !== t.f || !s.tex) return this
			const sw = min(srcL || s.width, s.width-srcX), sh = min(srcW || s.height, s.height-srcY)
			const mw = max(1, t.w>>dstMip), mh = max(1, t.h>>dstMip), cw = min(sw, mw-x), ch = min(sh, mh-y)
			if(cw <= 0 || ch <= 0) return this
			fl(); endPass()
			const whole = !x && !y && !srcX && !srcY && cw == s.width && ch == s.height && mw == s.width && mh == s.height
			// Integer and depth formats can't be resolved by WebGPU, and depth can only be copied whole: copy sample 0 with a shader instead
			if(s.bview && (s.msaa > 1 || t.f.dep && (!whole || t.f.enc))){ sampleCopy(s, t, x, y, l, dstMip, srcX, srcY, cw, ch); return this }
			if(t.f.sten && !t.f.dep && (s.msaa > 1 || !whole)){ console.warn('Gamma (WebGPU): multisampled or partial stencil surfaces cannot be pasted'); return this }
			const e = getEnc()
			s.u = t.u = gen
			if(s.msaa > 1){
				if(whole){
					e.beginRenderPass({colorAttachments: [{view: s.view, resolveTarget: tview(t, l, dstMip), loadOp: 'load', storeOp: 'store'}]}).end()
				}else{
					const tmp = device.createTexture({size: [s.width, s.height], format: t.f.g, usage: T_RENDER|T_COPY_SRC})
					e.beginRenderPass({colorAttachments: [{view: s.view, resolveTarget: tmp.createView(), loadOp: 'load', storeOp: 'store'}]}).end()
					e.copyTextureToTexture({texture: tmp, origin: [srcX, srcY, 0]}, {texture: t.tex, mipLevel: dstMip, origin: [x, y, l]}, [cw, ch, 1])
					tmp.u = gen; destroyLater.push(tmp)
				}
			}else e.copyTextureToTexture({texture: s.tex, origin: [srcX, srcY, 0], aspect: 'all'}, {texture: t.tex, mipLevel: dstMip, origin: [x, y, l]}, [cw, ch, 1])
			return this
		}
		// Image or array of images (one per layer, starting at l)
		if(!(tex instanceof Tex)) return new Promise((r, c) => resolveData(tex, img => {
			try{
				if(!Array.isArray(img)) img = [img]
				if(t.tex && img.length){
					beforeQueueWrite(t)
					for(let i = 0; i < img.length; i++) pasteExternal(t, img[i], x, y, l++, dstMip)
				}
				r(this)
			}catch(e){ c(e) }
		}, c))
		const {t: t2} = tex
		if(t2.f !== t.f || t2.src || !t2.tex || t2 === t) return this
		const sw = max(1, t2.w>>srcMip), sh = max(1, t2.h>>srcMip), dw = max(1, t.w>>dstMip), dh = max(1, t.h>>dstMip)
		srcW = min(srcW || sw, sw-srcX, dw-x); srcH = min(srcH || sh, sh-srcY, dh-y); srcD = min(srcD || t2.d, t2.d-srcL, t.d-l)
		if(srcW <= 0 || srcH <= 0 || srcD <= 0) return this
		fl(); endPass()
		getEnc().copyTextureToTexture({texture: t2.tex, mipLevel: srcMip, origin: [srcX, srcY, srcL]}, {texture: t.tex, mipLevel: dstMip, origin: [x, y, l]}, [srcW, srcH, srcD])
		t.u = t2.u = gen
		return this
	}
	pasteData(data, x=0, y=0, l=0, w=0, h=0, d=0, mip=0){
		const {t} = this
		if(t.src!==null || !t.tex) return this
		const f = t.f
		w = w || t.w; h = h || t.h; d = d || t.d
		if(f.dep){ depthWrite(t, data, x, y, l, w, h, d, mip); fd += data.byteLength*.25; return this }
		beforeQueueWrite(t)
		const g = toGPU(f, data, w*h*d)
		queue.writeTexture({texture: t.tex, mipLevel: mip, origin: [x, y, l]}, g, {bytesPerRow: w*f.gb, rowsPerImage: h}, [w, h, d])
		fd += data.byteLength*.25
		return this
	}
	readData(x=0, y=0, l=0, w=0, h=0, d=0, mip=0){
		const {t} = this
		if(t.src!==null) return null
		if(!t.tex) return Promise.reject('Texture deleted')
		w = w || t.w; h = h || t.h; d = d || t.d
		const f = t.f
		if(f.dep) return depthRead(t, x, y, l, w, h, d, mip)
		return performRead(f, w, h, d, (e, dst) => {
			e.copyTextureToBuffer({texture: t.tex, mipLevel: mip, origin: [x, y, l]}, dst, [w, h, d])
			t.u = gen
		})
	}
	delete(){
		const {t} = this
		if(!t.tex) return
		unbind(t)
		kill(t.tex)
		t.tex = t.view = t.vs = null; t.d = t.w = t.h = 0
		bgCaches.clear(); bindEpoch++
	}
	get options(){ return this.t.o&4095 }
	set options(o){
		const {t} = this
		if(t.k >= 0 && t.f.c == 0 && U[0]>>t.k&1) fl()
		t.o = o&4095; t.smp = null; bindEpoch++
	}
	setMipmapRange(s=0, e=65535){
		const {t} = this
		if(t.src!==null) return
		if(t.k >= 0 && t.f.c == 0 && U[0]>>t.k&1) fl()
		t.lmin = min(max(0, s), 32); t.lmax = min(max(0, e), 32); t.smp = null; bindEpoch++
	}
	genMipmaps(){
		const {t} = this
		if(t.src!==null||!t.tex) return
		genMips(t)
	}
}
Tex.prototype.msaa = Tex.prototype._msaa = 0

$.Texture = (w = 0, h = 0, d = 1, o = 0, f = $.Formats.RGBA, mips = 0) => {
	w = w>>>0||1; h = h>>>0||1; d = (d>>>0)||1
	mips = min((mips>>>0)||1, floor(log2(max(w, h)))+1)
	const t = newIdent(f, w, h, d, mips, o)
	createTex(t)
	initAlpha(t)
	return new Tex(t)
}
$.Texture.MAX_WIDTH = $.Texture.MAX_HEIGHT = DL.maxTextureDimension2D
$.Texture.MAX_LAYERS = DL.maxTextureArrayLayers
$.Texture.FILTER_32F = F32F
$.Texture.ANISOTROPY = 16
$.Texture.MAX_MSAA = 4
function deleteSurface(){
	if(!this.tex) return
	kill(this.tex); this.tex = this.view = null
}
function readSurface(x=0, y=0, w=0, h=0){
	if(this.msaa > 1 || !this.tex) return Promise.reject('Cannot read from a multisampled surface')
	w = w || this.width; h = h || this.height
	const f = this.f
	if(f.dep) return depthRead(this, x, y, 0, w, h, 1, 0)
	return performRead(f, w, h, 1, (e, dst) => {
		e.copyTextureToBuffer({texture: this.tex, origin: [x, y, 0]}, dst, [w, h, 1])
		this.u = gen
	})
}
$.Texture.Surface = (w=0, h=0, msaa=0, f=$.Formats.RGBA) => {
	w = w>>>0||1; h = h>>>0||1
	msaa = min(msaa>>>0, 4) > 1 ? 4 : 1
	// Integer and depth surfaces can't use WebGPU's resolve/copy for everything: they are pasted with a shader, which needs to read them (see sampleCopy())
	const tex = device.createTexture({size: [w, h], format: f.g, sampleCount: msaa, usage: T_RENDER|(msaa>1?0:T_COPY_SRC|T_COPY_DST)|(f.int||f.dep?T_BINDING:0)})
	return {tex, view: tex.createView(), bview: f.int||f.dep ? tex.createView({aspect: f.sten ? 'depth-only' : 'all'}) : null, width: w, height: h, msaa, _msaa: msaa, format: f, f, s: 0, u: 0, att: 0, delete: deleteSurface, readData: readSurface}
}
$.Texture.from = (src, o = 0, f = $.Formats.RGBA, mips = 0) => {
	if(!Array.isArray(src)) src = src == null ? [] : [src]
	if(!src.length) throw 'Zero-length image source'
	const t = newIdent(f, 0, 0, src.length, mips||1, o)
	t.src = src
	t.ld = false
	return new Tex(t)
}

// Dummy textures bound to unused slots
const dummy = [F_RGBA, $.Formats.R32F.c == 1 ? $.Formats.R32F : fmt('r32float', 1, 1, F32, 0, 4), $.Formats.RGBA8].map(f => {
	const t = newIdent(f, 1, 1, 1, 1, 0); createTex(t); t.smp = getSampler(t); return t
})

/* ------------------------------------------------------------------------------------------------
 * Draw targets & passes
 * ------------------------------------------------------------------------------------------------ */
// Drawing-related state
let pmask = 302024719, sh = null, shCount = 0, shp = null, lastd = null, curt = null
let fdc = 0, fs = 0, fd = 0
// Main target (the canvas). Unless rendering straight to the canvas is possible (AUTO_CLEAR_BUFFER without MSAA), a persistent texture is drawn to and copied/resolved to the canvas on flush()
let mainTex = null, mainTexView = null, mainSten = null, mainStenView = null, frameTex = null, frameView = null, mainTouched = false, lost = false
// MSAA is a hint: it is only honored without AUTO_CLEAR_BUFFER, where the canvas is already drawn through an intermediate texture (resolving it then replaces the copy, so it costs no extra pass)
const main = { s: flags&1 ? {s: 0} : null, main: true, flip: false, w: 0, h: 0, x: 0, y: 0, W: 0, H: 0, m: 0, t: [], L: [], M: [], v: [], cf: [mainFmt], dsf: flags&1 ? F_STENCIL : null, sc: (flags&24) == 16 ? 4 : 1, sig: '', ok: false, fresh: true, vv: 0 }
main.sig = canvasFormat + (mainFmt.noA ? '~' : '') + '|' + (flags&1 ? 'stencil8' : '') + '|' + main.sc
const mainColorView = () => {
	if(mainTex){ mainTex.u = gen; return mainTexView }
	const ct = gpu.getCurrentTexture()
	if(ct !== frameTex){ frameTex = ct; frameView = ct.createView(); main.fresh = true }
	return frameView
}
// Recompute a drawable target's pipeline signature and validity
const updTarget = t => {
	const cf = t.cf = []
	let w = -1, h = -1, sc = 0, ok = true, any = false
	for(let k = 0; k < t.t.length; k++){
		const x = t.t[k]
		if(k) cf.push(x ? x.f : null)
		if(!x) continue
		any = true
		const s = x._msaa ? x.msaa : 1, xw = x._msaa ? x.width : max(1, x.w>>t.M[k]), xh = x._msaa ? x.height : max(1, x.h>>t.M[k])
		if(w < 0) w = xw, h = xh, sc = s
		else if(w != xw || h != xh || sc != s) ok = false
	}
	t.dsf = t.t[0]?.f ?? null
	t.sc = sc || 1
	if(any && !ok) console.warn('Gamma (WebGPU): all targets of a Drawable must have the same size and sample count')
	t.ok = any && ok
	t.sig = cf.map(f => f ? f.g + (f.noA ? '~' : '') : '').join(',') + '|' + (t.dsf ? t.dsf.g : '') + '|' + t.sc + 'f'
}
const dsAttach = (f, view, clr) => {
	const d = { view }
	if(f.dep) d.depthLoadOp = clr && clr.d != null ? 'clear' : 'load', d.depthClearValue = clr?.d ?? 0, d.depthStoreOp = 'store'
	if(f.sten) d.stencilLoadOp = clr?.s ? 'clear' : 'load', d.stencilClearValue = 0, d.stencilStoreOp = 'store'
	return d
}
// Textures that are targets of the current pass (a bound one is replaced by a dummy in bind group 1, see getBg1())
const passTargets = []
const beginPass = (t, clr) => {
	endPass()
	if(!t.ok) return false
	for(const x of passTargets) if(x.k >= 0){ bindEpoch++; break }
	passTargets.length = 0
	const ca = []
	let ds = undefined
	if(t.main){
		const view = mainColorView(), fresh = main.fresh
		const c = clr?.c ?? (fresh ? [0, 0, 0, 0] : null)
		ca.push({ view, loadOp: c ? 'clear' : 'load', clearValue: c ? mainFmt.noA ? [c[0], c[1], c[2], 1] : c : undefined, storeOp: 'store' })
		if(mainSten) mainSten.u = gen, ds = dsAttach(F_STENCIL, mainStenView, {s: clr?.s || fresh})
		main.fresh = false; mainTouched = true
	}else{
		for(let k = 0; k < t.t.length; k++){
			const x = t.t[k]
			if(!x){ if(k) ca.push(null); continue }
			if(!x.tex) return false
			x.att = passSerial+1; x.u = gen
			passTargets.push(x); if(x.k >= 0) bindEpoch++
			if(!k){ ds = dsAttach(x.f, t.v[0], clr); continue }
			const f = x.f, c = clr?.c && !f.int ? clr.c : null
			ca.push({ view: t.v[k], loadOp: c ? 'clear' : 'load', clearValue: c ? f.noA ? [c[0], c[1], c[2], 1] : c : undefined, storeOp: 'store' })
		}
	}
	pass = getEnc().beginRenderPass({ colorAttachments: ca, depthStencilAttachment: ds })
	passT = t; passSerial++
	pSh = pPipe = null; pBg0 = pBg2 = -1; pBg0b = pBg1 = pBg2b = pBg3 = null; pVb0 = pVb1 = null; pIb = null; pVp = false
	if(t.dsf?.sten) pass.setStencilReference(255)
	return true
}
// Texture formats that are filled with alpha=1 on creation, since they have no real alpha channel
const initAlpha = t => {
	if(!t.f.noA || !t.f.r) return
	fl(); endPass()
	const e = getEnc()
	for(let l = 0; l < t.d; l++) for(let m = 0; m < t.m; m++)
		e.beginRenderPass({colorAttachments: [{view: tview(t, l, m), loadOp: 'clear', clearValue: [0, 0, 0, 1], storeOp: 'store'}]}).end()
	t.u = gen
}

// Viewport. The requested area may extend outside of the target, which WebGPU viewports cannot: the viewport is clamped and the difference is applied in the vertex shader
const vpf = new Float32Array(8), vpb = new Uint8Array(vpf.buffer)
let vpT = null, vpV = -1, vpGen = 0, vpOff = 0, vpOk = false
const vpRect = [0, 0, 0, 0]
const stageVp = t => {
	if(vpT === t && vpV === t.vv && vpGen === ring.e) return vpOk
	vpT = t; vpV = t.vv; vpGen = ring.e; pVp = false
	const x0 = max(t.x, 0), y0 = max(t.y, 0), x1 = min(t.x+t.W, t.w), y1 = min(t.y+t.H, t.h)
	if(!(x1 > x0 && y1 > y0)) return vpOk = false
	const rw = x1-x0, rh = y1-y0, sy = 2*t.H/rh, oy = 2*(t.y-y0)/rh-1
	vpf[0] = 2*t.W/rw; vpf[1] = 2*(t.x-x0)/rw-1
	vpf[2] = t.flip ? -sy : sy; vpf[3] = t.flip ? -oy : oy
	vpf[4] = t.flip ? 1 : -1; vpf[5] = t.h
	vpRect[0] = x0; vpRect[1] = t.flip ? y0 : t.h-y1; vpRect[2] = rw; vpRect[3] = rh
	vpOff = stage(vpb, 32)
	vpGen = ring.e
	return vpOk = true
}

/* ------------------------------------------------------------------------------------------------
 * Bind groups
 * ------------------------------------------------------------------------------------------------ */
const bgl0 = device.createBindGroupLayout({entries: [{binding: 0, visibility: S_VERTEX|S_FRAGMENT, buffer: {type: 'uniform', hasDynamicOffset: true, minBindingSize: 32}}]})
const emptyBgl = device.createBindGroupLayout({entries: []}), emptyBg = device.createBindGroup({layout: emptyBgl, entries: []})
let bg0 = null, bg0v = -1
const getBg0 = () => bg0v === ring.v ? bg0 : (bg0v = ring.v, bg0 = device.createBindGroup({layout: bgl0, entries: [{binding: 0, resource: {buffer: ring.buf, size: 32}}]}))
// Uniform buffers (bind group 2): one layout and bind group per size (in vec4s), shared by shaders
const ubgls = new Map(), ubgs = new Map()
const getUbgl = un => { let L = ubgls.get(un); if(!L) ubgls.set(un, L = device.createBindGroupLayout({entries: [{binding: 0, visibility: S_VERTEX|S_FRAGMENT, buffer: {type: 'uniform', hasDynamicOffset: true, minBindingSize: un*16}}]})); return L }
const getBg2 = un => {
	let b = ubgs.get(un)
	if(!b) ubgs.set(un, b = {v: -1, bg: null})
	if(b.v !== ring.v) b.v = ring.v, b.bg = device.createBindGroup({layout: getUbgl(un), entries: [{binding: 0, resource: {buffer: ring.buf, size: un*16}}]})
	return b.bg
}
const texLayouts = new Map(), bgCaches = new Map()
let tlId = 0
const getTexLayout = (nF, nD, nI) => {
	const key = nF+','+nD+','+nI
	let tl = texLayouts.get(key)
	if(tl) return tl
	const entries = []
	for(let k = 0; k < nF; k++) entries.push({binding: k, visibility: S_FRAGMENT, texture: {sampleType: 'float', viewDimension: '2d-array'}}, {binding: 32+k, visibility: S_FRAGMENT, sampler: {type: 'filtering'}})
	for(let k = 0; k < nD; k++) entries.push({binding: 64+k, visibility: S_FRAGMENT, texture: {sampleType: 'unfilterable-float', viewDimension: '2d-array'}})
	for(let k = 0; k < nI; k++) entries.push({binding: 96+k, visibility: S_FRAGMENT, texture: {sampleType: 'uint', viewDimension: '2d-array'}})
	tl = { id: ++tlId, n: nF+nD+nI, caps: [nF, nD, nI], ce: -1, cg: -1, cbg: null, sx: [], sv: [], L: nF+nD+nI ? device.createBindGroupLayout({entries}) : emptyBgl }
	texLayouts.set(key, tl)
	return tl
}
const getBg1 = tl => {
	if(!tl.n) return emptyBg
	// The last one of this layout, if no binding changed (bindEpoch, which also changes when a bound texture starts or stops
	// being a target, see beginPass()) in the same command buffer (textures are stamped with gen)
	if(tl.ce === bindEpoch && tl.cg === gen) return tl.cbg
	tl.ce = bindEpoch; tl.cg = gen
	// What the slots hold (tl.sx: textures, tl.sv: their views and samplers). The same views and samplers as tl.cbg: it's that one
	const caps = tl.caps, sx = tl.sx, sv = tl.sv
	let same = tl.cbg !== null, j = 0
	for(let c = 0; c < 3; c++){
		const b = bound[c], dm = dummy[c]
		for(let k = 0; k < caps[c]; k++, j++){
			let x = b[k]
			if(!x || !x.tex || x.att === passSerial) x = dm
			x.u = gen
			const v = x.view, sm = c ? null : x.smp ?? getSampler(x)
			if(sv[2*j] !== v || sv[2*j+1] !== sm) same = false, sv[2*j] = v, sv[2*j+1] = sm
			sx[j] = x
		}
	}
	if(same) return tl.cbg
	// Cached by a hash of the texture and sampler ids, checked against the views and samplers
	let h = tl.id
	for(let k = 0; k < j; k++) h = Math.imul(h ^ sx[k].id, 0x9e3779b1) ^ (k < caps[0] ? sv[2*k+1].id : 0)
	const list = bgCaches.get(h)
	if(list) for(const e of list){
		const a = e.sv
		let k = 0
		while(k < a.length && a[k] === sv[k]) k++
		if(k === a.length && e.tl === tl) return tl.cbg = e.bg
	}
	const entries = [], f = caps[0], d = f+caps[1]
	for(let k = 0; k < j; k++){
		if(k < f) entries.push({binding: k, resource: sv[2*k]}, {binding: 32+k, resource: sv[2*k+1]})
		else entries.push({binding: k < d ? 64+k-f : 96+k-d, resource: sv[2*k]})
	}
	if(bgCaches.size > 1024) bgCaches.clear()
	const bg = device.createBindGroup({layout: tl.L, entries})
	if(list) list.push({tl, sv: sv.slice(0, 2*j), bg})
	else bgCaches.set(h, [{tl, sv: sv.slice(0, 2*j), bg}])
	return tl.cbg = bg
}
// Bind group 3: the textures of GLSL sampler uniforms (s.g3, see Shader()), from s.T3. A float texture that cannot be filtered needs
// another binding type (and a nearest sampler): bit k of m3 is set when entry k has one, and selects a pipeline layout
const g3Mask = s => {
	let m3 = 0
	s.g3.forEach((e, k) => { const x = s.T3[e.j]; if(x && !e.int && x.f.c == 1 && (x.f.dep || !x.f.sten)) m3 |= 1<<k })
	return m3
}
const layout3 = (s, m3) => {
	let L = s.v.L3.get(m3)
	if(L) return L
	const entries = []
	s.g3.forEach((e, k) => {
		const uf = m3>>k&1
		entries.push({binding: e.b, visibility: S_FRAGMENT, texture: {sampleType: e.int ? 'uint' : uf ? 'unfilterable-float' : 'float', viewDimension: '2d-array'}})
		if(e.sb !== null) entries.push({binding: e.sb, visibility: S_FRAGMENT, sampler: {type: uf ? 'non-filtering' : 'filtering'}})
	})
	const bgl = device.createBindGroupLayout({entries})
	s.v.L3.set(m3, L = {id: ++tlId, bgl, layout: device.createPipelineLayout({bindGroupLayouts: [bgl0, s.v.tl.L, s.ubgl, bgl]})})
	return L
}
const X3 = []
const getBg3 = (s, m3) => {
	const L = layout3(s, m3), g3 = s.g3
	let key = 'g'+L.id+'|'
	for(let k = 0; k < g3.length; k++){
		const e = g3[k]
		let x = s.T3[e.j]
		// Same class as g3Mask() decided: an unusable texture is replaced with an empty one
		if(!x || (x.f.c == 2) != e.int || x.f.sten && !x.f.dep) x = dummy[e.int ? 2 : 0]
		else{
			if(x.src && !x.ld) Tex.load(x)
			if(!x.tex || x.att === passSerial) x = dummy[x.f.c]
		}
		x.u = gen
		X3[k] = x
		key += x.id + (e.sb === null ? ',' : ':' + (m3>>k&1 ? getSampler(x, true) : x.smp ?? getSampler(x)).id + ',')
	}
	let bg = bgCaches.get(key)
	if(!bg){
		const entries = []
		g3.forEach((e, k) => {
			const x = X3[k]
			entries.push({binding: e.b, resource: x.view})
			if(e.sb !== null) entries.push({binding: e.sb, resource: m3>>k&1 ? getSampler(x, true) : x.smp ?? getSampler(x)})
		})
		if(bgCaches.size > 1024) bgCaches.clear()
		bgCaches.set(key, bg = device.createBindGroup({layout: L.bgl, entries}))
	}
	return bg
}

/* ------------------------------------------------------------------------------------------------
 * Pipelines
 * ------------------------------------------------------------------------------------------------ */
const FACTORS = ['zero', 'one', 'src', 'one-minus-src', 'src-alpha', 'one-minus-src-alpha', 'dst-alpha', 'one-minus-dst-alpha', 'dst', 'one-minus-dst']
const OPS = [, 'add', 'min', 'max', , 'subtract', 'reverse-subtract']
const TOPO = ['point-list', 'line-list', 'line-strip', 'line-strip', 'triangle-list', 'triangle-strip', 'triangle-list']
const blendComp = (op, s, d) => (op = OPS[op] ?? 'add', op == 'min' || op == 'max' ? {operation: op, srcFactor: 'one', dstFactor: 'one'} : {operation: op, srcFactor: FACTORS[s] ?? 'one', dstFactor: FACTORS[d] ?? 'zero'})
const chunkFmt = (k, n) => { const sz = min(4, n-(k<<2)); return sz == 1 ? 'uint32' : 'uint32x'+sz }
let warnedType = false
const getPipeline = (s, t, persp, type, cull, ifmt, m3) => {
	// The last few combinations of this shader variant, most recent first, before the full lookup
	const plane = t.s ? t.s.s&7 : 0, pc = s.v.pc
	for(let k = 0; k < pc.length; k++){
		const c = pc[k]
		if(c.t === t && c.sig === t.sig && c.pm === pmask && c.plane === plane && c.persp === persp && c.type === type && c.cull === cull && c.ifmt === ifmt && c.m3 === m3){
			if(k) pc.splice(k, 1), pc.unshift(c)
			return c.p
		}
	}
	const p = getPipeline1(s, t, persp, type, cull, ifmt, m3, plane)
	if(pc.unshift({t, sig: t.sig, pm: pmask, plane, persp, type, cull, ifmt, m3, p}) > 4) pc.pop()
	return p
}
const getPipeline1 = (s, t, persp, type, cull, ifmt, m3, plane) => {
	const key = (persp?'p':'')+type+cull+(ifmt||'')+'|'+t.sig+'|'+pmask+'|'+plane+'|'+m3
	const P = s.v.P
	let p = P.get(key)
	if(p !== undefined) return p
	const m = pmask, sc = t.sc
	const noBlend = (m<<1>>12) == 147473
	let bad = false
	const targets = t.cf.map((f, k) => {
		if(!f) return null
		const out = k < s.outputs
		if(out && s.otypes[k] != f.int) bad = true
		let wm = out ? m&15 : 0
		if(f.noA) wm &= 7
		return { format: f.g, writeMask: wm, blend: !noBlend && f.bl ? { color: blendComp(m>>25&7, m>>11&15, m>>18&15), alpha: blendComp(m>>28&7, m>>15&7, m>>22&7) } : undefined }
	})
	if(bad){
		if(!warnedType) warnedType = true, console.warn('Gamma (WebGPU): shader output type (float/integer) does not match the draw target. Draw skipped')
		P.set(key, null)
		return null
	}
	const ds = t.dsf
	let depthStencil = undefined
	if(ds){
		const st = m&240 ? { compare: m&32 ? m&16 ? 'never' : 'not-equal' : m&16 ? 'equal' : 'always', failOp: 0, depthFailOp: 0, passOp: 0 } : { compare: 'always', failOp: 'keep', depthFailOp: 'keep', passOp: 'keep' }
		if(m&240) st.failOp = st.depthFailOp = st.passOp = m&128 ? m&64 ? 'invert' : 'replace' : m&64 ? 'zero' : 'keep'
		depthStencil = { format: ds.g, stencilFront: st, stencilBack: st, stencilReadMask: 1<<plane, stencilWriteMask: m&192 ? 1<<plane : 0 }
		if(ds.dep) depthStencil.depthWriteEnabled = !!(m&256), depthStencil.depthCompare = ['always', 'greater-equal', 'less-equal', 'never'][m>>9&3]
	}
	const matW = 3+s.three, A = s.attrs, nA = A+3>>2, vc = s.vertex._vcount, rows = 2+persp
	const instAttrs = [{shaderLocation: 0, offset: 0, format: 'float32x'+matW}, {shaderLocation: 1, offset: matW*4, format: 'float32x'+matW}]
	if(persp) instAttrs.push({shaderLocation: 2, offset: matW*8, format: 'float32x'+matW})
	for(let k = 0; k < nA; k++) instAttrs.push({shaderLocation: 3+k, offset: (matW*rows+k*4)*4, format: chunkFmt(k, A)})
	const vAttrs = []
	for(let k = 0; k < vc+3>>2; k++) vAttrs.push({shaderLocation: 3+nA+k, offset: k*16, format: chunkFmt(k, vc)})
	const topology = TOPO[type], strip = topology.endsWith('strip')
	p = device.createRenderPipeline({
		layout: s.g3 ? layout3(s, m3).layout : s.v.layout,
		vertex: { module: s.v.mod, entryPoint: persp ? 'GL_vp' : 'GL_vm', buffers: [
			{ arrayStride: (matW*rows+A)*4, stepMode: 'instance', attributes: instAttrs },
			{ arrayStride: vc*4, stepMode: 'vertex', attributes: vAttrs }
		]},
		// Encoded depth must be written by the shader, but only matters if depth is tested or written (otherwise keep early depth testing)
		fragment: { module: s.v.mod, entryPoint: ds?.enc && m&1792 ? 'GL_fmE' : s.fd && !ds?.dep ? 'GL_fmN' : 'GL_fm', targets },
		primitive: { topology, stripIndexFormat: strip && ifmt ? ifmt : undefined, cullMode: cull ? cull == 1 ? 'front' : 'back' : 'none', frontFace: t.flip ? 'cw' : 'ccw' },
		depthStencil,
		multisample: { count: sc, alphaToCoverageEnabled: sc > 1 && m < 0 }
	})
	P.set(key, p)
	return p
}

// Index buffers generated on the CPU, cached per geometry sub-range until the next upload(). { b: buffer, n: count, t: type to draw as }
// TRIANGLE_FAN and LINE_LOOP don't exist in WebGPU, and WebGPU only restarts strips. With rot (the shader has flat varyings), every type but POINTS is drawn as a
// list in which each primitive is rotated so that its first vertex (WebGPU's provoking vertex) is its last in WebGL. A rotation
// keeps the winding, and primitives stay in order. Primitive restart splits the input into runs, for lists too, as in WebGL
const emulate = (gt, s, l, type, rot) => {
	const key = s+','+l+','+type+(rot?'r':'')
	let e = gt.emu.get(key)
	if(e !== undefined) return e
	const idx = gt.idx, RS = idx ? idx.BYTES_PER_ELEMENT == 2 ? 65535 : 4294967295 : -1
	const n = idx ? min(l, gt.icnt-s) : min(l, gt.cnt-s), out = [], r = []
	const run = () => {
		const m = r.length
		if(!type) out.push(...r)
		else if(type == 6) for(let k = 2; k < m; k++) rot ? out.push(r[k], r[0], r[k-1]) : out.push(r[0], r[k-1], r[k])
		else if(type == 5) for(let k = 2; k < m; k++) k&1 ? out.push(r[k], r[k-1], r[k-2]) : out.push(r[k], r[k-2], r[k-1])
		else if(type == 4) for(let k = 2; k < m; k += 3) out.push(r[k], r[k-2], r[k-1])
		else if(type == 2 && !rot){ if(m){ if(out.length) out.push(4294967295); out.push(...r, r[0]) } }
		else if(type == 1) for(let k = 1; k < m; k += 2) out.push(r[k], r[k-1])
		else{
			for(let k = 1; k < m; k++) out.push(r[k], r[k-1])
			if(type == 2 && m > 1) out.push(r[0], r[m-1])
		}
		r.length = 0
	}
	for(let k = 0; k < n; k++){
		const v = idx ? idx[s+k] : s+k
		if(v === RS) run()
		else r.push(v)
	}
	run()
	e = out.length ? { b: mkBuf(new Uint32Array(out), B_INDEX), n: out.length, t: type == 2 && !rot ? 3 : type < 4 ? +!!type : 4 } : null
	gt.emu.set(key, e)
	return e
}
const mkBuf = (data, usage) => {
	const n = data.byteLength+3&-4, b = device.createBuffer({size: max(4, n), usage: usage|B_COPY_DST})
	if(n){
		if(n != data.byteLength){ const p = new Uint8Array(n); p.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)); data = p }
		queue.writeBuffer(b, 0, data.buffer, data.byteOffset, n)
	}
	b.u = 0
	return b
}

// Record a batch: `n` instances whose data is in [bs, i)
const record = n => {
	const t = curt, s = sh, g = shp
	if(!t || !t.ok || !s || !g) return
	const gt = g.t
	if(gt._vcount !== s.vertex._vcount || !gt.vb) return
	let type = g._t&7, start = g._s, len = g._l, ib = gt.ib, ifmt = gt.ifmt
	// CW_ONLY|CCW_ONLY: no triangle is left
	if(type > 3 && (g._t&48) == 48) return
	// Flat varyings: WebGPU takes them from the first vertex, WebGL from the last (see emulate())
	const rot = s.vertex.nf > 0
	if(type == 6 || type == 2 || type && rot || gt.rs && (type < 2 || type == 4)){
		const e = emulate(gt, start, len, type, rot)
		if(!e) return
		ib = e.b; ifmt = 'uint32'; start = 0; len = e.n; type = e.t
	}else if(ib) len = min(len, gt.icnt-start)
	else len = min(len, gt.cnt-start)
	if(!(len > 0)) return
	const persp = shCount-s.attrs > 8
	const m3 = s.g3 ? g3Mask(s) : 0
	const pipe = getPipeline(s, t, persp, type, g._t>>4&3, ifmt, m3)
	if(!pipe) return
	if(i*4 > instBuf.size){
		// Bigger buffer rather than a submit (see stage()): batches recorded so far read the current one, which gets their data now
		if(bs > instLo) queue.writeBuffer(instBuf, instLo*4, iarr.buffer, instLo*4, (bs-instLo)*4)
		instLo = bs
		instBuf.u = gen; kill(instBuf)
		instBuf = device.createBuffer({size: (i*4+65535&-65536)*2, usage: B_VERTEX|B_COPY_DST})
	}
	// Stage the viewport and uniforms. A new ring buffer invalidates already staged data, so retry until none happens
	for(;;){
		const e0 = ring.e
		if(!stageVp(t)) return
		if(s.un && (s.ud || s.ug !== ring.e)){ s.uo = stage(s.ubb, s.un*16); s.ug = ring.e; s.ud = false }
		if(e0 === ring.e) break
	}
	if(passT !== t && !beginPass(t, null)) return
	if(!pVp) pass.setViewport(vpRect[0], vpRect[1], vpRect[2], vpRect[3], 0, 1), pVp = true
	if(pPipe !== pipe) pass.setPipeline(pPipe = pipe)
	// Bind groups 1 and 2 have shader-specific layouts
	// Bind groups stay set across shaders: a bind group's layout is that of the same index in every shader that gets it
	if(pSh !== s) pSh = s, pBg3 = null
	const bg0 = getBg0()
	if(pBg0 !== vpOff || pBg0b !== bg0) pass.setBindGroup(0, pBg0b = bg0, [pBg0 = vpOff])
	const bg1 = getBg1(s.v.tl)
	if(pBg1 !== bg1) pass.setBindGroup(1, pBg1 = bg1)
	if(s.un){
		const bg2 = getBg2(s.un)
		if(pBg2 !== s.uo || pBg2b !== bg2) pass.setBindGroup(2, pBg2b = bg2, [pBg2 = s.uo])
	}else if(pBg2b !== emptyBg) pass.setBindGroup(2, pBg2b = emptyBg), pBg2 = -1
	if(s.g3){
		const bg3 = getBg3(s, m3)
		if(pBg3 !== bg3) pass.setBindGroup(3, pBg3 = bg3)
	}
	// The batch starts at int bs: firstInstance from the binding's offset, if a whole number of instances (shCount ints) away
	if(pVb0 !== instBuf || (bs-pVb0Base) % shCount) pass.setVertexBuffer(0, pVb0 = instBuf, (pVb0Base = bs)*4)
	const fi = (bs-pVb0Base)/shCount
	if(pVb1 !== gt.vb) pass.setVertexBuffer(1, pVb1 = gt.vb)
	gt.vb.u = gen
	if(ib){
		ib.u = gen
		if(pIb !== ib) pass.setIndexBuffer(pIb = ib, ifmt)
		pass.drawIndexed(len, n, start, 0, fi)
	}else pass.draw(len, n, start, fi)
}
// Flushes the batch when the draw being added runs out of slots, keeping those its textures already hold: ts are their auto()
// results so far (slot | flags, negative if none). Called by the code that Shader() generates, only then
const drawHeld = (...ts) => {
	let k0 = 0, k1 = 0, k2 = 0
	for(let t of ts){
		if(t < 0) continue
		t &= 255
		if(t < base[1]) k0 |= 1<<t
		else if(t < base[2]) k1 |= 1<<t-base[1]
		else k2 |= 1<<t-base[2]
	}
	draw(k0, k1, k2)
}
// Record the current batch, if any. k0..k2: texture slots to keep reserved (see auto())
function draw(k0 = 0, k1 = 0, k2 = 0){
	if(i > bs){
		const n = (i-bs)/shCount
		fdc++; fs += n; fd += i-bs
		record(n)
		bs = i
	}
	U[0] = R[0]|k0; U[1] = R[1]|k1; U[2] = R[2]|k2
}
const fl = () => { if(i > bs) draw() }
// Draw with shader s, sz ints per instance and geometry g: called by the code that Shader() generates when one changes. Stores to
// these variables are done here rather than there: in that code, a store to a variable declared outside eval() is slow in V8
const useShader = (s, sz, g) => { fl(); if(sh !== s) switchTo(s); shCount = sz; shp = g }
const switchTo = s => {
	sh = s
	const c = s.v.tl.caps
	cap[0] = c[0]; cap[1] = c[1]; cap[2] = c[2]
	base[0] = 0; base[1] = c[0]; base[2] = c[0]+c[1]
	U[0] = U[1] = U[2] = R[0] = R[1] = R[2] = 0
	s.B()
}

// Clear the area of a target through a draw rather than a load op, to honor a partial color mask
const clearMods = new Map()
let clearBgl = null
const quadClear = (t, cm, c) => {
	const key = t.sig+'|'+cm
	let p = clearMods.get(key)
	if(!p){
		clearBgl ??= device.createBindGroupLayout({entries: [{binding: 0, visibility: S_FRAGMENT, buffer: {type: 'uniform', hasDynamicOffset: true, minBindingSize: 16}}]})
		let outs = ''
		t.cf.forEach((f, k) => { if(f && !f.int) outs += `@location(${k})c${k}:vec4f,` })
		const code = `@group(0)@binding(0)var<uniform>c:vec4f;
${FS_VERT}
${outs ? `struct O{${outs}}
@fragment fn f()->O{var o:O;${t.cf.map((f, k) => f && !f.int ? `o.c${k} = c;` : '').join('')} return o;}` : '@fragment fn f(){}'}`
		const mod = device.createShaderModule({code})
		const ds = t.dsf
		p = device.createRenderPipeline({
			layout: device.createPipelineLayout({bindGroupLayouts: [clearBgl]}),
			vertex: {module: mod, entryPoint: 'v'},
			fragment: {module: mod, entryPoint: 'f', targets: t.cf.map(f => f ? {format: f.g, writeMask: f.int ? 0 : cm&(f.noA?7:15)} : null)},
			primitive: {topology: 'triangle-list'},
			depthStencil: ds ? Object.assign({format: ds.g, stencilWriteMask: 0}, ds.dep ? {depthWriteEnabled: false, depthCompare: 'always'} : {}) : undefined,
			multisample: {count: t.sc}
		})
		clearMods.set(key, p)
	}
	const cb = new Float32Array(c)
	let off
	for(;;){ const g0 = gen; off = stage(new Uint8Array(cb.buffer), 16); if(g0 === gen) break }
	if(passT !== t && !beginPass(t, null)) return
	if(p.bgv !== ring.v) p.bgv = ring.v, p.bg = device.createBindGroup({layout: clearBgl, entries: [{binding: 0, resource: {buffer: ring.buf, size: 16}}]})
	pass.setPipeline(p); pPipe = pSh = null; pBg0 = pBg2 = -1; pBg0b = pBg1 = pBg2b = pBg3 = null
	pass.setBindGroup(0, p.bg, [off])
	pass.setViewport(0, 0, t.w, t.h, 0, 1); pVp = false
	pass.draw(3)
}

/* ------------------------------------------------------------------------------------------------
 * Drawables
 * ------------------------------------------------------------------------------------------------ */
$.Drawable = () => new Drw2D({ s: null, main: false, flip: true, w: 0, h: 0, x: 0, y: 0, W: 0, H: 0, m: 0, t: [], L: [], M: [], v: [], cf: [], dsf: null, sc: 1, sig: '', ok: false, vv: 0 })
$.Drawable.MAX_TARGETS = DL.maxColorAttachments
$.Drawable.DRAW_16F = true
$.Drawable.DRAW_32F = true
$.Drawable.BLEND_32F = F32B
$.Drawable.DRAW_R11F_G11F_B10F = R11
// No WebGPU feature makes rgb9e5ufloat renderable
$.Drawable.DRAW_RGB9_E5 = false
$.Drawable.BLEND_RGB9_E5 = false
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
	draw(...values){ this.drawv(values) }
	drawRect(x=0, y=0, w=1, h=1, ...values){ this.drawRectv(x, y, w, h, values) }
	drawMat(a=1, b=0, c=0, d=1, e=0, f=0, ...values){ this.drawMatv(a, b, c, d, e, f, values) }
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
	draw(...values){ this.drawv(values) }
	drawRect(x=0, y=0, w=1, h=1, ...values){ this.drawRectv(x, y, w, h, values) }
	drawMat(a=1, b=0, c=0, d=1, e=0, f=0, ...values){ this.drawMatv(a, b, c, d, e, f, values) }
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
	draw(...values){ this.drawv(values) }
	drawCube(x=0, y=0, z=0, xs=1, ys=1, zs=1, ...values){ this.drawCubev(x, y, z, xs, ys, zs, values) }
	drawMat(a=1, b=0, c=0, d=0, e=1, f=0, g=0, h=0, i=1, j=0, k=0, l=0, ...values){ this.drawMatv(a, b, c, d, e, f, g, h, i, j, k, l, values) }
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
	draw(...values){ this.drawv(values) }
	drawCube(x=0, y=0, z=0, xs=1, ys=1, zs=1, ...values){ this.drawCubev(x, y, z, xs, ys, zs, values) }
	drawMat(a=1, b=0, c=0, d=0, e=1, f=0, g=0, h=0, i=1, j=0, k=0, l=0, ...values){ this.drawMatv(a, b, c, d, e, f, g, h, i, j, k, l, values) }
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
const genericDel = tx => {
	if(!tx) return
	if(tx._msaa) tx.delete()
	else if(tx.tex) Tex.prototype.delete.call({t: tx})
}
// w, h: size of the whole target (the mip level drawn to). x, y, W, H: area to draw to (viewport), in pixels, from the sub-texture's coordinates
const setDrwArea = (t, tex, mip) => {
	if(tex._msaa) t.x = t.y = 0, t.w = t.W = tex.width, t.h = t.H = tex.height, t.m = tex._msaa
	else{
		const {x, y, w, h} = tex, tw = t.w = max(1, tex.t.w>>mip), th = t.h = max(1, tex.t.h>>mip)
		t.m = 0
		t.W = round((x+w)*tw) - (t.x = round(x*tw))
		t.H = round((y+h)*th) - (t.y = round(y*th))
	}
	t.vv++
}
// Detach slot `id` (0 = depth/stencil) of a drawable target
const detach = (t, id) => {
	t.t[id] = null; t.v[id] = null
	while(t.t.length && !t.t[t.t.length-1]) t.t.pop(), t.v.pop(), t.L.pop(), t.M.pop()
	if(!id) t.s = null
	if(!t.t.length) t.w = t.h = t.x = t.y = t.W = t.H = t.m = 0
}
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
		if(curt !== t) fl(), curt = t
		if(pmask !== m) fl(), pmask = m
		lastd = this
	},
	setTarget(id=0, tex=null, l=0, mip=0){
		const {t} = this
		if(t.main) return
		fl()
		if(passT === t) endPass()
		if(curt === t) curt = null
		lastd = null
		id = id+1>>>0
		if(!tex){
			if(t.t[id]) detach(t, id)
			return updTarget(t)
		}
		const msaa = tex._msaa, ident = msaa ? tex : tex.t
		if(!ident.tex) return
		unbind(ident)
		while(t.t.length <= id) t.t.push(null), t.v.push(null), t.L.push(0), t.M.push(0)
		t.t[id] = ident; t.L[id] = l; t.M[id] = mip
		t.v[id] = msaa ? ident.view : tview(ident, l, mip)
		a: {
			for(let k = id; k--; ) if(t.t[k]) break a
			setDrwArea(t, tex, mip)
		}
		if(!id) t.s = ident.f.sten ? ident : null
		updTarget(t)
	},
	setViewport(x=0, y=0, w=this.t.w, h=this.t.h){
		const {t} = this
		if(curt === t) fl()
		t.x = x; t.y = y
		t.W = w; t.H = h
		t.vv++
	},
	auto(w, h, msaa=0, ...f){
		const t = this.t, ret = []
		for(let i = 1; i < f.length; i++) ret.push(null)
		ret[-1] = null
		if(w==t.w&&h==t.h&&msaa==t.m){
			let d = t.t.length-f.length
			for(let i = f.length; i--; ){
				let tx = t.t[i]
				if(tx?.f != f[i]){
					genericDel(tx)
					this.setTarget(i-1, ret[i-1] = f[i] ? msaa ? $.Texture.Surface(w, h, msaa, f[i]) : $.Texture(w, h, 1, 0, f[i], 99):null)
				}else ret[i-1] = tx._msaa ? tx : new Tex(tx)
			}
			if(d>0){
				for(let i = f.length; d--;) genericDel(t.t[i]), this.setTarget(i++-1, null)
			}else if(d<0){
				for(let i = t.t.length; d++; i++) this.setTarget(i-1, ret[i-1] = f[i] ? msaa ? $.Texture.Surface(w, h, msaa, f[i]) : $.Texture(w, h, 1, 0, f[i], 99):null)
			}
		}else{
			for(const tx of t.t) genericDel(tx)
			this.clearTargets()
			let i = -1
			for(const f1 of f)
				this.setTarget(i, ret[i++] = f1 ? msaa > 0 ? $.Texture.Surface(w, h, msaa, f1) : $.Texture(w, h, 1, 0, f1, 99) : null)
		}
		return ret
	},
	clearTargets(){
		const {t} = this
		if(t.main||!t.t.length) return
		fl()
		if(passT === t) endPass()
		if(curt === t) curt = null
		lastd = null
		t.t.length = t.v.length = t.L.length = t.M.length = 0
		t.w = t.h = t.x = t.y = t.W = t.H = t.m = 0
		t.s = null
		updTarget(t)
	},
	clear(r, g, b, a, d = Infinity, sten = true){
		if(typeof r=='object') d=g??Infinity,sten=b??true, a=r.w??0,b=r.z??0,g=r.y,r=r.x
		else r ??= 0, g ??= r, b ??= r, a ??= r
		fl()
		if(lastd!==this) this._setv(), lastd = null
		const {t} = this
		fdc++
		if(!t.ok) return
		const m = pmask, cm = m&15
		let sc = false
		if(sten && t.s){ const q = t.s.s = t.s.s+1&7; if(!q) sc = true }
		const dc = m&256 && t.dsf?.dep ? t.dsf.enc ? encDepth(1e-19/d) : min(1, max(0, 1e-19/d)) : null
		if(cm == 15 || dc != null || sc) beginPass(t, {c: cm == 15 ? [r, g, b, a] : null, d: dc, s: sc})
		if(cm && cm != 15) quadClear(t, cm, [r, g, b, a])
	},
	clearStencil(){
		fl()
		if(lastd!==this) this._setv(), lastd = null
		const s = this.t.s
		if(!s) return
		const q = s.s = s.s+1&7
		if(!q && this.t.ok) beginPass(this.t, {c: null, d: null, s: true}), fdc++
	},
	delete(){
		fl()
		const {t} = this
		if(t.main) return
		if(passT === t) endPass()
		if(curt === t) curt = lastd = null
		t.t.length = t.v.length = t.L.length = t.M.length = 0
		t.ok = false
	},
	perspective: false
})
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

/* ------------------------------------------------------------------------------------------------
 * Geometry
 * ------------------------------------------------------------------------------------------------ */
// WGSL helpers. Components of a list of u32 "chunks" named pre0, pre1, ..., holding n components in total (the last chunk may be a scalar or smaller vector)
const comp = (pre, c, n) => n-(c&-4) > 1 ? `${pre}${c>>2}.${'xyzw'[c&3]}` : `${pre}${c>>2}`
const comps = (pre, st, sz, n, ctor) => {
	if(sz == 1) return comp(pre, st, n)
	if((st>>2) == (st+sz-1>>2) && n-(st&-4) > 1) return `${pre}${st>>2}.${'xyzw'.slice(st&3, (st&3)+sz)}`
	const a = []
	for(let j = 0; j < sz; j++) a.push(comp(pre, st+j, n))
	return `${ctor}(${a})`
}
const wtype = (t, sz) => { const k = t&64 ? 0 : t>>4&3; return sz == 1 ? ['f32', 'i32', 'u32'][k] : `vec${sz}${'fiu'[k]}` }
const typed = (t, sz, u) => (t&64 ? 0 : t>>4&3) == 2 ? u : `bitcast<${wtype(t, sz)}>(${u})`
const chunkType = (k, n) => { const s = min(4, n-(k<<2)); return s == 1 ? 'u32' : `vec${s}u` }

const vfgen = (three, vparams, _defaults = []) => {
	vparams = typeof vparams=='number' ? [vparams] : vparams || []
	let id = 0, _vcount = 2+three, lerp = 4, flat = 0
	const items = [], vFnParams = [], vFnBody = ['']
	for(const t of vparams){
		if((t&15)>=12) throw 'Vertex parameter cannot be a texture'
		const sz = (t&3)+1, isFlat = t>15
		_defaults[id] ??= sz==1?0:sz==2?v2z:sz==3?v3z:v4z
		vFnParams.push(`${id}:a${id}=_defaults[${id}]`)
		const A = (t&63)>13?'iarr[i+':'arr[i+'
		if(sz==1) vFnBody.push(A+_vcount+']=a'+id)
		else for(let j=0;j<sz;j++) vFnBody.push(A+(_vcount+j)+']=a'+id+'.'+'xyzw'[j])
		items.push({id, t, sz, src: _vcount, flat: isFlat, dst: isFlat ? flat : lerp})
		if(isFlat) flat += sz; else lerp += sz
		_vcount += sz
		id++
	}
	vFnBody[0] = `let{i,arr,iarr}=this;if((this.i=i+${_vcount})>arr.length){${ArrayBuffer.prototype.transfer ? `iarr=this.iarr=new Int32Array(iarr.buffer.transfer(i+${_vcount}<<3))` : `const oa=iarr;iarr=this.iarr=new Int32Array(i+${_vcount}<<1);iarr.set(oa,0)`};arr=this.arr=new Float32Array(iarr.buffer)}`
	vFnBody.push('return i')
	const _pack = eval(`(function({${vFnParams}}){${vFnBody.join(';')}})`)
	return {three, _pack, _vcount, items, nl: lerp+3>>2, nf: flat+3>>2}
}
class Geo2D extends t2D{
	constructor(t,s=0,L=0,tp=5,a=1,b=0,c=0,d=1,e=0,f=0){ super(a,b,c,d,e,f); this.t = t; this._s = s; this._l = L; this._t = tp }
	sub(start = this.t._size, length = 0, type = this._t){ return new Geo2D(this.t, start>>>0, length>>>0, type&63, this.a, this.b, this.c, this.d, this.e, this.f) }
	sub3d(start = this.t._size, length = 0, type = this._t){ return new Geo3t2D(this.t, start>>>0, length>>>0, type&63, this.a, this.b, this.c, this.d, 0, 0, this.e, this.f) }
	addPoint(x, y, ...v){ return this.addPointv(x, y, v) }
	add(...v){ return this.addv(v) }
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
	addPoint(x, y, ...v){ return this.addPointv(x, y, v) }
	add(...v){ return this.addv(v) }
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
	addPoint(x, y, z, ...v){ return this.addPointv(x, y, z, v) }
	add(...v){ return this.addv(v) }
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
	addPoint(x, y, z, ...v){ return this.addPointv(x, y, z, v) }
	add(...v){ return this.addv(v) }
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
const y = Object.getOwnPropertyDescriptors({
	get size(){ return this.t._size },
	get uploadCount(){ return this.t._usize },
	get vertex(){ return this.t.vtx },
	get end(){ return this._s + this._l },
	set end(a){ if(shp === this) fl(); a >>>= 0; if(a >= this._s) this._l = a - this._s; else this._l = this._s - a, this._s = a },
	get start(){ return this._s },
	set start(a){ if(shp === this) fl(); this._s = a>>>0 },
	get length(){ return this._l },
	set length(a){ if(shp === this) fl(); this._l = a>>>0 },
	get type(){ return this._t },
	set type(a){ if(shp === this) fl(); this._t = a&63 },
	get identity(){ return this.t },
	upload(order = null){
		const {t} = this
		if(shp && t === shp.t) fl()
		const n = t.i*4
		if(t.vb && (t.vb.u === gen || t.vb.size < n)) kill(t.vb), t.vb = null
		if(n){
			t.vb ??= device.createBuffer({size: n, usage: B_VERTEX|B_COPY_DST})
			queue.writeBuffer(t.vb, 0, t.iarr.buffer, 0, n)
		}
		for(const e of t.emu.values()) e && kill(e.b)
		t.emu.clear()
		kill(t.ib); t.ib = t.ifmt = t.idx = null; t.icnt = 0; t.rs = false
		if(order){
			if(Array.isArray(order)){
				let max = 0
				for(const n of order) if(n>max) max=n
				const buf = max>254 ? max>65534 ? new Uint32Array(order.length) : new Uint16Array(order.length) : new Uint8Array(order.length)
				buf.set(order, 0)
				order = buf
			}
			let idx
			if(order.BYTES_PER_ELEMENT == 1){
				// WebGPU has no 8-bit indices
				idx = new Uint16Array(order.length)
				for(let k = 0; k < order.length; k++){ const v = order[k]&255; idx[k] = v == 255 ? 65535 : v }
			}else idx = order.BYTES_PER_ELEMENT == 2 ? new Uint16Array(order) : new Uint32Array(order)
			t.idx = idx; t.icnt = idx.length
			// Restart indices: WebGPU only restarts strips, so lists that have any are drawn through emulate()
			t.rs = idx.includes(idx.BYTES_PER_ELEMENT == 2 ? 65535 : 4294967295)
			t.ifmt = idx.BYTES_PER_ELEMENT == 2 ? 'uint16' : 'uint32'
			t.ib = mkBuf(idx, B_INDEX)
		}
		t.cnt = t._size
		// (Each geometry gets its own empty buffer: a shared one would be detached by the first ArrayBuffer.transfer())
		t.iarr = new Int32Array(0)
		t.arr = new Float32Array(t.iarr.buffer)
		t.i = 0
		t._usize = this._l = order ? order.length : t._size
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
			const oa = t.iarr
			iarr = t.iarr = new Int32Array(l)
			t.iarr.set(oa, 0)
			t.arr = new Float32Array(t.iarr.buffer)
		}
		let j = 0
		while(i < l)
			iarr[i++] = f[j++]<<24|f[j++]<<16|f[j++]<<8|f[j++]
		t.i = l
		t._size += (f.length*.25>>>0)/t._vcount
	},
	dup(){
		const {t} = this
		if(!t.i) return -1
		let i = t.i, oi = i-t._vcount
		let {iarr} = t, end = t.i = i+t._vcount
		if(iarr.length < end){
			const oa = t.iarr
			iarr = t.iarr = new Int32Array(end*2)
			t.iarr.set(oa, 0)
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
const geoData = v => { const arr = new Float32Array(16); return {arr, iarr: new Int32Array(arr.buffer), i: 0, vtx: v, _pack: v._pack, _vcount: v._vcount, _size: 0, _usize: 0, vb: null, ib: null, ifmt: null, idx: null, rs: false, cnt: 0, icnt: 0, emu: new Map()} }
$.Geometry2D = (v = null, type=5) => {
	if(typeof v == 'number') type = v, v = null
	v ??= $.Geometry2D.Vertex.DEFAULT
	if(v.three) return null
	return new Geo2D(geoData(v),0,0,type)
}
$.Geometry3D = (v = null, type=5) => {
	if(typeof v == 'number') type = v, v = null
	v ??= $.Geometry3D.Vertex.DEFAULT
	if(!v.three) return null
	return new Geo3D(geoData(v),0,0,type)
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

/* ------------------------------------------------------------------------------------------------
 * Shaders (WGSL)
 * ------------------------------------------------------------------------------------------------ */
const NT = min(DL.maxSampledTexturesPerShaderStage, 32), NS = min(DL.maxSamplersPerShaderStage, 32)
const maxIS = DL.maxInterStageShaderVariables ?? (DL.maxInterStageShaderComponents ?? 60)>>2
// Dynamic texture access: a texture is an i32 (slot | layer<<8 | wrap mode<<24), dispatched with a switch
// wf/wi: the shader has float/integer textures, so their helpers must exist even in a variant with no slot of those classes
const texFns = (nF, nD, nI, wf = false, wi = false) => {
	if(!(nF+nD+nI+wf+wi)) return ''
	let s = ''
	const sw = (cases, def) => `switch(u&255){${cases}default:{}}return ${def};`
	for(let k = 0; k < nF; k++) s += `@group(1)@binding(${k})var GL_f${k}:texture_2d_array<f32>;@group(1)@binding(${32+k})var GL_s${k}:sampler;\n`
	for(let k = 0; k < nD; k++) s += `@group(1)@binding(${64+k})var GL_d${k}:texture_2d_array<f32>;\n`
	for(let k = 0; k < nI; k++) s += `@group(1)@binding(${96+k})var GL_i${k}:texture_2d_array<u32>;\n`
	// Nearest sampling for textures that cannot be filtered, with the texture's wrapping mode
	if(nD+nI) s += `fn GL_wr(c:i32,n:i32,m:i32)->i32{if(m==1){return((c%n)+n)%n;}if(m==2){let p=2*n;let k=((c%p)+p)%p;return select(k,p-1-k,k>=n);}return clamp(c,0,n-1);}
fn GL_lc(d:vec2u,L:u32,u:i32,p:vec3f)->vec3i{let s=vec2i(d);let c=vec2i(floor(p.xy*vec2f(d)));let w=(u>>24)&15;return vec3i(GL_wr(c.x,s.x,w&3),GL_wr(c.y,s.y,w>>2),clamp(i32(round(p.z)),0,i32(L)-1));}\n`
	let fc = '', fp = '', uc = '', up = '', sz = ''
	const size = T => `{return vec3i(vec2i(textureDimensions(${T},l)),i32(textureNumLayers(${T})));}`
	// Unfilterable (D) slots hold encoded-depth textures too: their reads (dd) are decoded by GL_dd() when bit 28 is set
	const near = (T, dd) => `{let c=GL_lc(textureDimensions(${T}),textureNumLayers(${T}),u,p);return ${dd ? `GL_dd(textureLoad(${T},c.xy,c.z,0),u)` : `textureLoad(${T},c.xy,c.z,0)`};}`
	for(let k = 0; k < nF; k++){
		fc += `case ${k}:{return textureSample(GL_f${k},GL_s${k},p.xy,i32(round(p.z)));}`
		fp += `case ${k}:{return textureLoad(GL_f${k},p.xy,p.z,l);}`
		sz += `case ${k}:${size('GL_f'+k)}`
	}
	for(let k = 0; k < nD; k++){
		const j = nF+k, T = 'GL_d'+k
		fc += `case ${j}:${near(T, true)}`
		fp += `case ${j}:{return GL_dd(textureLoad(${T},p.xy,p.z,l),u);}`
		sz += `case ${j}:${size(T)}`
	}
	if(nD) s += `fn GL_dd(v:vec4f,u:i32)->vec4f{if(((u>>28)&1)!=0){return vec4f(GL_dec(v.x),v.yzw);}return v;}\n`
	for(let k = 0; k < nI; k++){
		const j = nF+nD+k, T = 'GL_i'+k
		uc += `case ${j}:${near(T, false)}`
		up += `case ${j}:{return textureLoad(${T},p.xy,p.z,l);}`
		sz += `case ${j}:${size(T)}`
	}
	if(nF+nD || wf) s += `fn fGetColor(u:i32,p:vec3f)->vec4f{${sw(fc, 'vec4f(0.)')}}
fn fGetPixel(u:i32,p:vec3i,l:i32)->vec4f{${sw(fp, 'vec4f(0.)')}}
fn dGetValue(u:i32,p:vec3f)->f32{return 1e-19/fGetColor(u,p).x;}
fn dGetPixel(u:i32,p:vec3i,l:i32)->f32{return 1e-19/fGetPixel(u,p,l).x;}\n`
	if(nI || wi) s += `fn uGetColor(u:i32,p:vec3f)->vec4u{${sw(uc, 'vec4u(0u)')}}
fn uGetPixel(u:i32,p:vec3i,l:i32)->vec4u{${sw(up, 'vec4u(0u)')}}
fn iGetColor(u:i32,p:vec3f)->vec4i{return bitcast<vec4i>(uGetColor(u,p));}
fn iGetPixel(u:i32,p:vec3i,l:i32)->vec4i{return bitcast<vec4i>(uGetPixel(u,p,l));}\n`
	s += `fn getSize(u:i32,l:i32)->vec3i{${sw(sz, 'vec3i(0)')}}\n`
	return s
}
// A COLOR/FCOLOR/ICOLOR/UCOLOR param or uniform: v is the texture (or < 0 for a flat color), d the crop (or flat color)
const colorFn = (name, t, v, d) => {
	const T = t==14 ? 'vec4i' : t==15 ? 'vec4u' : 'vec4f', G = t==14 ? 'iGetColor' : t==15 ? 'uGetColor' : 'fGetColor'
	return `fn ${name}(uv:vec2f)-> ${T}{let v= ${v};let d= ${d};if(v<0){return ${t==15 ? 'd' : `bitcast<${T}>(d)`};}let c=bitcast<vec4f>(d);return ${G}(v,vec3f(uv*c.zw+c.xy,f32((v>>8)&65535)));}\n`
}
// Minimal preprocessor: object-like #define, applied to whole identifiers (not after a '.')
const preprocess = (src, defs) => {
	src = src.replace(/^[ \t]*#define[ \t]+([A-Za-z_]\w*)[ \t]*(.*)$/gm, (_, n, v) => (defs[n] = v.trim(), ''))
	for(let k = 0; k < 8; k++){
		let ch = false
		src = src.replace(/(?<![\w.])[A-Za-z_]\w*/g, w => w in defs ? (ch = true, defs[w]) : w)
		if(!ch) break
	}
	return src
}
// GLSL is translated with glerse (see loadGlerse()), in the environment of the WebGL2 backend, declared below for glerse.
// The WGSL that the backend generates (the "prelude") implements it
let glerse = null
const glType = (t, sz) => { const k = t&64 ? 0 : t>>4&3; return sz == 1 ? ['float', 'int', 'uint'][k] : ['', 'i', 'u'][k]+'vec'+sz }
// Texture helpers that take a sampler (the WebGL2 backend's are macros). Those that take a slot are in the prelude (see texFns())
const GLSL_SAMPLER_FNS = `vec4 fGetColor(sampler2DArray t,vec3 p){return texture(t,p);}
vec4 fGetPixel(sampler2DArray t,ivec3 p,int l){return texelFetch(t,p,l);}
float dGetValue(sampler2DArray t,vec3 p){return 1e-19/texture(t,p).x;}
float dGetPixel(sampler2DArray t,ivec3 p,int l){return 1e-19/texelFetch(t,p,l).x;}
uvec4 uGetColor(usampler2DArray t,vec3 p){return texture(t,p);}
uvec4 uGetPixel(usampler2DArray t,ivec3 p,int l){return texelFetch(t,p,l);}
ivec4 iGetColor(usampler2DArray t,vec3 p){return ivec4(texture(t,p));}
ivec4 iGetPixel(usampler2DArray t,ivec3 p,int l){return ivec4(texelFetch(t,p,l));}
#define color color0
#define getColor fGetColor
#define getPixel fGetPixel
#define getSize textureSize
`
// glerse's dFdy() (with flipY) is dpdy(x): the WebGL2 backend's y axis points up in every target, so it is flipped for those that are not (GL_VP.y.x, see stageVp())
const flipDy = c => {
	for(let k = 0; (k = c.indexOf('dpdy(', k)) >= 0;){
		if(k && /\w/.test(c[k-1])){ k += 5; continue }
		let d = 0, e = k+5
		for(; e < c.length; e++){ const ch = c[e]; if(ch == '(') d++; else if(ch == ')'){ if(!d) break; d-- } }
		c = c.slice(0, k) + '(GL_VP.y.x*dpdy(' + c.slice(k+5, e) + '))' + c.slice(e+1)
		k += 16
	}
	return c
}
const glslError = e => 'GLSL Error: ' + (e?.message ?? e)
/* Shader variants. Each variant of a shader splits the texture slots (see auto()) between the 3 classes differently, and has
 * its own WGSL module, pipeline layout and pipelines. A shader starts with one variant. When a draw can't get a slot for a
 * texture even after a flush (all slots of its class are used by this draw), starve() moves the shader to a variant that fits
 * the slots this draw uses plus that one. Variants are made the first time they are needed, at most MAX_VARIANTS per shader */
const MAX_VARIANTS = 3
const variant = (s, caps) => {
	const key = caps+''
	let v = s.V.get(key)
	if(v) return v
	const tl = getTexLayout(caps[0], caps[1], caps[2]), code = s.mkCode(texFns(caps[0], caps[1], caps[2], s.fc > 0, s.ic > 0))
	v = {caps, tl, code, P: new Map(), pc: [], L3: new Map(), layout: device.createPipelineLayout({bindGroupLayouts: [bgl0, tl.L, s.ubgl]}), mod: device.createShaderModule({code})}
	v.mod.getCompilationInfo?.().then(info => {
		const e = info.messages.filter(m => m.type == 'error')
		if(e.length) console.error('WGSL Error:\n' + e.map(m => `${m.lineNum}:${m.linePos}: ${m.message}`).join('\n') + '\n\n' + code.split('\n').map((l, i) => (i+1) + '\t' + l).join('\n'))
	})
	s.V.set(key, v)
	return v
}
// Slots per class [F, D, I] for a demand d (the least slots of each class): D and I are rounded up to a multiple of 4 (so that
// close demands share a variant), the rest goes to the classes the shader declares (intFrac of it to float), a quarter of
// the float slots being unfilterable. Filterable slots need a sampler each: past the limit they become unfilterable. null if
// it cannot fit
const capsFor = (s, d) => {
	const n = s.nT, r4 = x => x && min(x+3&-4, n)
	if(d[0] > s.nS) return null
	let f = d[0], u = r4(d[1]), i = r4(d[2])
	if(f+u+i > n) u = d[1], i = d[2]
	if(f+u+i > n) return null
	const rest = n-f-u-i, a = !s.fc ? 0 : !s.ic ? rest : round(s.intFrac*rest)
	i += rest-a
	const fl = f+u+a
	u = min(max(u, fl >= 2 ? max(1, fl>>2) : 0), fl-f)
	f = fl-u
	if(f > s.nS) u += f-s.nS, f = s.nS
	return [f, u, i]
}
const popcnt = x => { let n = 0; for(; x; x &= x-1) n++; return n }
let starveWarned = false
// Texture t found no slot in this draw: switch the current shader s to a variant that fits it (see variant()), after which
// the draw allocates its slots again. false if there is none, and t is not drawn
const starve = (s, t) => {
	const d = [popcnt(U[0]|R[0]), popcnt(U[1]|R[1]), popcnt(U[2]|R[2])]
	d[t.f.c]++
	let v = null
	for(const w of s.V.values()) if(w.caps[0] >= d[0] && w.caps[1] >= d[1] && w.caps[2] >= d[2]){ v = w; break }
	if(!v && s.V.size < MAX_VARIANTS){ const caps = capsFor(s, d); if(caps) v = variant(s, caps) }
	if(!v){
		if(!starveWarned) starveWarned = true, console.warn('Gamma (WebGPU): a draw uses more textures of one kind than its shader can bind: some are not drawn (see WEBGPU_BROKEN.md)')
		return false
	}
	fl()
	s.v = v
	switchTo(s)
	return true
}
$.Shader = (src, {params, defaults: _defaults, uniforms, uniformDefaults: _uDefaults, outputs=4, vertex = $.Geometry2D.Vertex.DEFAULT, intFrac=0.5}={}) => {
	// A string is GLSL. {glsl, wgsl}: WGSL is used if there is any
	let glsl = null
	if(src && typeof src == 'object'){
		if(typeof src.wgsl == 'string') src = src.wgsl
		else if(typeof src.glsl == 'string') glsl = src.glsl
		else throw 'Shader source must be a string (GLSL) or {glsl, wgsl}'
	}else glsl = src+''
	// GLSL declarations of the environment (gdecl), sampler uniforms (ghead, t3), WGSL for GLSL names (gvars, gfns)
	const gdecl = [], gvars = {__proto__: null}, gfns = {}, t3 = [], T3 = []
	let ghead = ''
	params = typeof params=='number' ? [params] : params || []
	uniforms = typeof uniforms=='number' ? [uniforms] : uniforms || []
	_defaults = _defaults !== undefined ? Array.isArray(_defaults) ? [..._defaults] : [_defaults] : []
	_uDefaults = _uDefaults !== undefined ? Array.isArray(_uDefaults) ? [..._uDefaults] : [_uDefaults] : []
	outputs = typeof outputs=='number' ? [outputs] : outputs || []
	if(outputs.length > $.Drawable.MAX_TARGETS) throw `Too many shader outputs (Drawable.MAX_TARGETS == ${$.Drawable.MAX_TARGETS})`
	const three = vertex.three, matW = 3+three
	const defs = {__proto__: null}, late = [], fdecl = []
	let fc = 0, ic = 0, attrs = 0, id = 0
	const fnParams = [], fnBody = [''], texCheck = [], tvars = []
	for(const t of params){
		let sz = (t&3)+1
		if((t&15)>=12){ if((t&15)>13) ic++; else fc++ }
		_defaults[id] ??= sz==1?0:sz==2?v2z:sz==3?v3z:t>=28&&t<32?null:v4z
		fnParams.push(`${id}:a${id}=_defaults[${id}]`)
		const A = t>13?'iarr[j+':'arr[j+', off = attrs, n = id
		if(t>=12&&t<16){
			const int = t>13
			const held = tvars.length ? `drawHeld(${tvars})` : 'draw()'
			texCheck.push(`t${n}=-1;if(a${n}.t){if((t${n}=auto(a${n}.t,${int}))==-1){${held};if((t${n}=auto(a${n}.t,${int}))==-1&&starve(s,a${n}.t))continue L}if(t${n}>=0)t${n}|=a${n}.l<<8}`)
				tvars.push('t'+n)
			fnBody.push(`iarr[j+${off}]=t${n};if(t${n}>=0)arr[j+${off+1}]=a${n}.x,arr[j+${off+2}]=a${n}.y,arr[j+${off+3}]=a${n}.w,arr[j+${off+4}]=a${n}.h;else ${A}${off+1}]=a${n}.x,${A}${off+2}]=a${n}.y,${A}${off+3}]=a${n}.z,${A}${off+4}]=a${n}.w`)
			late.push(N => fdecl.push(colorFn('param'+n, t, `bitcast<i32>(${comp('GL_I.a', off, N)})`, comps('GL_I.a', off+1, 4, N, 'vec4u'))))
			// As in the WebGL2 backend, ICOLOR params give a uvec4
			gdecl.push(`${int?'u':''}vec4 param${n}(vec2);`)
			if(t == 14) gfns[`param${n}`] = uv => `bitcast<vec4u>(param${n}(${uv}))`
			sz = 5
		}else if(t>=28&&t<32){
			const int = t>29
			const held = tvars.length ? `drawHeld(${tvars})` : 'draw()'
			texCheck.push(`t${n}=a${n}?.t?auto(a${n}.t,${int}):-2;if(t${n}==-1){${held};if((t${n}=auto(a${n}.t,${int}))==-1&&starve(s,a${n}.t))continue L}`)
				tvars.push('t'+n)
			fnBody.push(`iarr[j+${off}]=t${n}`)
			late.push(N => defs['param'+n] = `bitcast<i32>(${comp('GL_I.a', off, N)})`)
			gdecl.push(`int param${n};`)
			sz = 1
		}else{
			if(sz==1) fnBody.push(A+off+']=a'+n)
			else for(let k=0;k<sz;k++) fnBody.push(A+(off+k)+']=a'+n+'.'+'xyzw'[k])
			late.push(N => defs['param'+n] = typed(t, sz, comps('GL_I.a', off, sz, N, 'vec'+sz+'u')))
			gdecl.push(`${glType(t, sz)} param${n};`)
		}
		attrs += sz
		id++
	}
	id = 0
	let un = 0
	const uniFnParams = [], uniFnBody = [], bindBody = [], states = []
	for(const t of uniforms){
		const sz = (t&3)+1, n = id, k = un
		// GLSL: TEXTURE uniforms are samplers of their own (bind group 3, see getBg3()), not slots
		const smp = glsl !== null && t>=28&&t<32
		if((t&15)>=12 && !smp){ if((t&15)>13) ic++; else fc++ }
		_uDefaults[id] ??= sz==1?0:sz==2?v2z:sz==3?v3z:t>=28&&t<32?null:v4z
		uniFnParams.push(`a${n}=_uDefaults[${n}]`)
		if(smp){
			const int = t>29
			uniFnBody.push(`T3[${t3.length}]=a${n}?.t??null`)
			t3.push({n, int})
			ghead += `uniform ${int?'u':''}sampler2DArray uni${n};`
		}else if(t>=28&&t<32){
			const int = t>29
			states.push(`,s${n}=null`)
			uniFnBody.push(`s${n}=a${n}?.t??null`)
			bindBody.push(`I[${k*4}]=s${n}?auto(s${n},${int}):-1`)
			defs['uni'+n] = `bitcast<i32>(GL_U.u[${k}].x)`
			un++
		}else if(t>=12&&t<16){
			const int = t>13, A = int ? 'I' : 'Fv'
			states.push(`,s${n}=null,l${n}=0`)
			uniFnBody.push(`if(s${n}=a${n}.t??null){l${n}=a${n}.l;Fv[${k*4+4}]=a${n}.x;Fv[${k*4+5}]=a${n}.y;Fv[${k*4+6}]=a${n}.w;Fv[${k*4+7}]=a${n}.h}else{${A}[${k*4+4}]=a${n}.x;${A}[${k*4+5}]=a${n}.y;${A}[${k*4+6}]=a${n}.z;${A}[${k*4+7}]=a${n}.w}`)
			bindBody.push(`I[${k*4}]=s${n}?auto(s${n},${int})|l${n}<<8:-1`)
			fdecl.push(colorFn('uni'+n, t, `bitcast<i32>(GL_U.u[${k}].x)`, `GL_U.u[${k+1}]`))
			gdecl.push(`${t==14?'i':t==15?'u':''}vec4 uni${n}(vec2);`)
			un += 2
		}else{
			const A = t<16 ? 'Fv' : t<32 ? 'I' : 'Uv'
			if(sz==1) uniFnBody.push(`${A}[${k*4}]=a${n}`)
			else for(let j=0;j<sz;j++) uniFnBody.push(`${A}[${k*4+j}]=a${n}.${'xyzw'[j]}`)
			defs['uni'+n] = typed(t, sz, `GL_U.u[${k}].${'xyzw'.slice(0, sz)}`)
			gdecl.push(`${glType(t, sz)} uni${n};`)
			un++
		}
		id++
	}
	if(fc+ic>16) throw 'Shaders cannot use more than 16 textures/colors'
	for(const f of late) f(attrs)
	const nA = attrs+3>>2, vc = vertex._vcount, nV = vc+3>>2
	if(3+nA+nV > DL.maxVertexAttributes || vertex.nl+vertex.nf+nA > maxIS) throw 'Too many shader parameters'
	Object.freeze(_defaults)
	Object.freeze(_uDefaults)
	// Texture slots per class: see variant(). Sampler uniforms (GLSL) count against the same limits
	const nT = NT-t3.length, nS = NS-t3.filter(u => !u.int).length
	if(fc+ic > nT) throw 'Too many textures/colors for this device'

	// Vertex stage
	let vi = `@location(0)m0:vec${matW}f,@location(1)m1:vec${matW}f`, vo = '@builtin(position)GL_p:vec4f,@location(0)v0:vec4f', copy = '', vbody = ''
	const fields = ['i.m0', 'i.m1']
	for(let k = 0; k < nA; k++) vi += `,@location(${3+k})a${k}:${chunkType(k, attrs)}`, fields.push('i.a'+k), copy += `o.a${k}=i.a${k};`
	for(let k = 0; k < nV; k++) vi += `,@location(${3+nA+k})o${k}:${chunkType(k, vc)}`, fields.push('i.o'+k)
	let loc = 1
	for(let k = 1; k < vertex.nl; k++) vo += `,@location(${loc++})v${k}:vec4f`
	for(let k = 0; k < vertex.nf; k++) vo += `,@location(${loc++})@interpolate(flat)V${k}:vec4u`
	for(let k = 0; k < nA; k++) vo += `,@location(${loc++})@interpolate(flat)a${k}:${chunkType(k, attrs)}`
	for(const it of vertex.items){
		const u = comps('i.o', it.src, it.sz, vc, `vec${it.sz}u`), V = it.flat ? 'V' : 'v'
		vbody += it.flat ? `let GL_t${it.id}=${u};` : `let GL_t${it.id}=bitcast<${it.sz==1?'f32':`vec${it.sz}f`}>(${u});`
		for(let j = 0; j < it.sz; j++){ const c = it.dst+j; vbody += `o.${V}${c>>2}.${'xyzw'[c&3]}=GL_t${it.id}${it.sz>1?'.'+'xyzw'[j]:''};` }
		gdecl.push(`${glType(it.t, it.sz)} vparam${it.id};`)
		defs['vparam'+it.id] = it.flat ? typed(it.t, it.sz, comps('GL_I.V', it.dst, it.sz, Infinity, `vec${it.sz}u`)) : comps('GL_I.v', it.dst, it.sz, Infinity, `vec${it.sz}f`)
	}
	const P = 2+three
	const vsh = `struct GL_VI{${vi}}
struct GL_VIP{${vi},@location(2)m2:vec${matW}f}
struct GL_VO{${vo}}
struct GL_VPB{s:vec4f,y:vec4f}
@group(0)@binding(0)var<uniform>GL_VP:GL_VPB;
fn GL_v(i:GL_VI,m2:vec${matW}f)->GL_VO{
var o:GL_VO;
let p=bitcast<vec${P}f>(${comps('i.o', 0, P, vc, `vec${P}u`)});
let q=vec${matW}f(1.,p);
let w=dot(q,m2);
o.GL_p=vec4f(dot(q,i.m0)*GL_VP.s.x+w*GL_VP.s.y,dot(q,i.m1)*GL_VP.s.z+w*GL_VP.s.w,1e-19,w);
o.v0=vec4f(p,${three ? '' : '0., '}w);
${copy}${vbody}
return o;
}
@vertex fn GL_vm(i:GL_VI)->GL_VO{return GL_v(i,vec${matW}f(1.${', 0.'.repeat(matW-1)}));}
@vertex fn GL_vp(i:GL_VIP)->GL_VO{return GL_v(GL_VI(${fields}),i.m2);}
`
	// Fragment stage
	Object.assign(defs, {color: 'color0', pos: three ? 'GL_I.v0.xyz' : 'GL_I.v0.xy', depth: 'GL_I.v0.w', face_ccw: 'GL_FF', yDir: 'GL_VP.y.x', getColor: 'fGetColor', getPixel: 'fGetPixel'}, defs)
	const usesDepth = glsl !== null ? /\b(setDepth|gl_FragDepth)\b/.test(glsl) : /\bsetDepth\b/.test(src)
	const ff = glsl !== null ? /\b(gl_FrontFacing|face_ccw)\b/.test(glsl) : /\bface_ccw\b/.test(src)
	const otypes = outputs.map(o => o==16||o==32)
	const prelude = `${vsh}
var<private>GL_I:GL_VO;
${otypes.map((u, k) => `var<private>color${k}:vec4${u?'u':'f'};`).join('')}
${usesDepth ? 'var<private>GL_D:f32;\nfn setDepth(f:f32){GL_D=1e-19/f;}' : ''}${ff ? '\nvar<private>GL_FF:bool;' : ''}
${un ? `struct GL_UB{u:array<vec4u,${un}>}\n@group(2)@binding(0)var<uniform>GL_U:GL_UB;` : ''}
${WGSL_DEPTH}`
	// Every name that texFns() can declare, for glerse to keep clear of
	const allTex = texFns(nT, nT, nT, true, true)
	let user, mainFn = 'main', g3 = null
	if(glsl === null) user = preprocess(src, defs)
	else{
		glerse ??= loadGlerse()
		otypes.forEach((u, k) => { gdecl.push(`${u?'u':''}vec4 color${k};`); gvars['color'+k] = 'color'+k })
		gdecl.push(`${three ? 'vec3' : 'vec2'} pos;float depth;bool face_ccw;void setDepth(float);`)
		if(fc) gdecl.push('vec4 fGetColor(int,vec3);vec4 fGetPixel(int,ivec3,int);float dGetValue(int,vec3);float dGetPixel(int,ivec3,int);')
		if(ic) gdecl.push('uvec4 uGetColor(int,vec3);uvec4 uGetPixel(int,ivec3,int);ivec4 iGetColor(int,vec3);ivec4 iGetPixel(int,ivec3,int);')
		// textureSize() of a slot, as in the WebGL2 backend
		if(fc+ic) gdecl.push('ivec3 textureSize(int,int);'), gfns['textureSize(int, int)'] = 'getSize'
		for(const k in defs) if(/^(v?param|uni)\d+$/.test(k)) gvars[k] = defs[k]
		Object.assign(gvars, {pos: defs.pos, depth: defs.depth, gl_FragDepth: 'GL_D', gl_FrontFacing: 'GL_FF', face_ccw: 'GL_FF', gl_PointCoord: 'vec2f(.5)',
			// gl_FragCoord counts from the bottom of the target
			gl_FragCoord: 'vec4f(GL_I.GL_p.x,select(GL_VP.y.y-GL_I.GL_p.y,GL_I.GL_p.y,GL_VP.y.x>0.),GL_I.GL_p.zw)'})
		let ir, r
		try{ ir = glerse.parse(ghead + '\n' + glsl, glerse.define(gdecl.join('\n') + '\n' + GLSL_SAMPLER_FNS, glerse.builtins.es300Fragment)) }
		catch(e){ throw glslError(e).replace(/ at (\d+):(\d+)$/, (_, l, c) => ` at ${l-1}:${c}`) }
		const gp = prelude + allTex + fdecl.join('')
		try{ r = glerse.toWGSL(ir, {group: 3, flipY: true, prelude: gp, functions: gfns, variables: gvars}) }
		catch(e){ throw glslError(e) }
		if(r.buffers.length) throw 'GLSL Error: uniforms are declared with the uniforms option of Shader()'
		if(!(mainFn = r.names['main()'])) throw 'GLSL Error: no main()'
		if(r.initFunction) mainFn = r.initFunction + '();' + mainFn
		g3 = r.textures.map(x => {
			const j = t3.findIndex(u => 'uni'+u.n == x.name)
			if(j < 0) throw 'GLSL Error: textures are declared with the uniforms option of Shader() (TEXTURE, ITEXTURE, ...)'
			return {j, b: x.binding, sb: x.samplerBinding, int: x.sampleType != 'float'}
		})
		const pt = gp.trim()
		user = flipDy(r.code.slice(r.code.indexOf(pt) + pt.length))
	}
	// Entry points. GL_fm: the shader. GL_fmN: the same without frag_depth, for targets without depth (WebGPU requires a depth
	// aspect when it is written). GL_fmE: for targets with encoded depth (see encDepth()), always writes the depth
	const fin = ff ? ',@builtin(front_facing)GL_ff:bool' : ''
	const fbegin = `GL_I = GL_in;${ff ? 'GL_FF = GL_ff;' : ''}${usesDepth ? 'GL_D = GL_in.GL_p.z;' : ''} ${mainFn}();`
	const fo = otypes.map((u, k) => `@location(${k})c${k}:vec4${u?'u':'f'},`).join(''), fd = '@builtin(frag_depth)d:f32,'
	const entry = (name, fields, d) => fields ? `struct ${name}_O{${fields}}
@fragment fn ${name}(GL_in:GL_VO${fin})-> ${name}_O{${fbegin} var GL_o:${name}_O;${otypes.map((_, k) => `GL_o.c${k}=color${k};`).join('')}${d ? `GL_o.d=${d};` : ''} return GL_o;}\n`
		: `@fragment fn ${name}(GL_in:GL_VO${fin}){${fbegin}}\n`
	// The code of a variant, tex being its texFns()
	const code = tex => `diagnostic(off, derivative_uniformity);
${prelude}${tex}${fdecl.join('')}
${user}
${entry('GL_fm', usesDepth ? fo+fd : fo, usesDepth && 'GL_D')}${usesDepth ? entry('GL_fmN', fo, '') : ''}${entry('GL_fmE', fo+fd, `GL_enc(${usesDepth ? 'GL_D' : 'GL_in.GL_p.z'})`)}`
	const ub = new ArrayBuffer(max(16, un*16))
	fnBody[0] = `sz+=${attrs};if(lastd!==this){this._setv();const _shp=this._shp;if(sh!==s||sz!==shCount||shp!==_shp)useShader(s,sz,_shp)}`+(texCheck.length ? `let ${tvars};L:for(;;){${texCheck.join(';')};break}` : '')+`const k=grow(sz),j=k+sz-${attrs}`
	fnBody.push('return k')
	const s = eval(`let __${states.join('')};const Fv=new Float32Array(ub),I=new Int32Array(ub),Uv=new Uint32Array(ub);const B=function(){${bindBody.join(';')};${bindBody.length?'s.ud=true;':''}R[0]=U[0];R[1]=U[1];R[2]=U[2]},s=function(sz,{${fnParams}}){${fnBody.join(';')}};s.uniforms=(function(${uniFnParams}){if(sh===s)fl();${uniFnBody.join(';')};s.ud=true;if(sh===s){U[0]=U[1]=U[2]=0;B()}});s.B=B;s`)
	s.vertex = vertex
	s.three = three
	s.outputs = outputs.length
	s.otypes = otypes
	s.attrs = attrs
	s.un = un; s.ubb = new Uint8Array(ub); s.ud = true; s.ug = -1; s.uo = 0
	s.mkCode = code; s.fc = fc; s.ic = ic; s.nT = nT; s.nS = nS; s.intFrac = intFrac
	s.ubgl = un ? getUbgl(un) : emptyBgl
	s.g3 = g3?.length ? g3 : null; s.T3 = T3; s.fd = usesDepth
	// The first variant: one slot per declared texture/color, the rest split as intFrac says
	s.V = new Map()
	s.v = variant(s, capsFor(s, [fc, 0, ic]))
	s.src = s.v.code
	return s
}
$.Shader.UINT = $.Shader({wgsl: `fn main(){color=param0;}`}, { params: $.UVEC4, outputs: $.UINT })
$.Shader.BLACK = $.Shader({wgsl: `fn main(){color=vec4f(0.,0.,0.,1.);}`})
$.Shader.SIMPLE = $.Shader({wgsl: `fn main(){color=param0;}`}, { params: [$.VEC4] })
$.Shader.DEFAULT = $.Shader({wgsl: `fn main(){color=param0(pos)*param1;}`}, { params: [$.COLOR, $.VEC4], defaults: [void 0, $.vec4.one] })
$.Shader.COLOR_3D_XZ = $.Shader({wgsl: `fn main(){color=param0(pos.xz);}`}, { params: [$.COLOR], vertex: $.Geometry3D.Vertex.DEFAULT })
$.Shader.SHADED_3D = $.Shader({wgsl: `fn main(){let c=param0(pos.xz);color=vec4f(c.rgb*(1.+dot(normalize(cross(dpdx(pos),dpdy(pos)*yDir)),param1)),c.a);}`}, { params: [$.COLOR, $.VEC3], defaults: [void 0, $.vec3(-.15,-.3,0)], vertex: $.Geometry3D.Vertex.DEFAULT })

/* ------------------------------------------------------------------------------------------------
 * Frame
 * ------------------------------------------------------------------------------------------------ */
let lastClr = 0
const onfl = []
$.onFlush = f => onfl.push(f)
const present = () => {
	mainTouched = false
	if(!mainTex) return
	fl(); endPass()
	const ct = gpu.getCurrentTexture()
	mainTex.u = gen
	if(main.sc > 1){
		getEnc().beginRenderPass({colorAttachments: [{view: mainTexView, resolveTarget: ct.createView(), loadOp: 'load', storeOp: 'store'}]}).end()
	}else getEnc().copyTextureToTexture({texture: mainTex}, {texture: ct}, [main.w, main.h])
}
$.flush = () => {
	fl()
	if(mainTouched) present()
	if(enc || bs || ring.used) submitNow()
	const now = performance.now()
	if(now-lastClr > 1000 && !i){
		lastClr = now
		arr = new Float32Array(max(1024, arr.length>>>1)), iarr = new Int32Array(arr.buffer)
	}
	for(const f of onfl) try{f()}catch(e){Promise.reject(e)}
}
const ctx = $.ctx = new Drw2D(main)
$.setSize = (w = 0, h = 0) => {
	fl()
	if(passT === main) endPass()
	can.width = w; can.height = h
	w = can.width; h = can.height
	main.w = main.W = w; main.h = main.H = h
	main.x = main.y = 0; main.vv++
	if(mainTex) kill(mainTex), mainTex = null
	if(mainSten) kill(mainSten), mainSten = null
	if(w && h){
		if(!(flags&8)) mainTexView = (mainTex = device.createTexture({size: [w, h], format: canvasFormat, sampleCount: main.sc, usage: T_RENDER|(main.sc > 1 ? 0 : T_COPY_SRC)})).createView()
		if(flags&1) mainStenView = (mainSten = device.createTexture({size: [w, h], format: 'stencil8', sampleCount: main.sc, usage: T_RENDER})).createView()
	}
	main.ok = !!(w && h)
	main.fresh = true
	if(main.s) main.s.s = 0
}
$.wait = () => new Promise(r => {
	if(enc || i > bs) afterSubmit.push(() => queue.onSubmittedWorkDone().then(r))
	else queue.onSubmittedWorkDone().then(r)
})
device.lost.then(() => { lost = true })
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
		if(lost) return $.glLost?.(), $.glLost = null
		fl()
		curt = lastd = null
		if(main.s) main.s.s = 0
		$.dt = max(.001, min(-($.t-($.t=performance.now()*.001)), .5))
		ctx.reset()
		try{ render() }finally{
			fl()
			if(!fdc) ctx.clear()
			$.flush()
			$.frameCpu = performance.now()*.001 - $.t
			$.frameDrawCalls = fdc; $.frameSprites = fs; $.frameData = fd*4+fdc*24; fdc = fs = fd = 0
		}
	})
	return $
}
return $}
Object.assign(Gamma, {
	bitmapOpts: imageBitmapOpts,
	// Bound, as the browser's throws if called as a method of something else
	fetch: $.fetch.bind($),
	STENCIL: 1, ALPHA_CHANNEL: 2, AUTO_CLEAR_BUFFER: 8, MSAA: 16
})})()

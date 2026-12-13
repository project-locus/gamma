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
	fetch(val).then(a => a.blob()).then(toBitmap).then(cb, err)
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

// ---- glerse (GLSL ES 3.00 -> WGSL): https://github.com/BlobTheKat/glerse at cf8ec3535e, src/glerse.js and src/glerse-wgsl.js ----
// Vendored unchanged except: `export` removed, BUILTINS switch reduced to es300Fragment. Loaded on first use of a GLSL shader
const loadGlerse = () => {
const { define, parse, builtins } = (() => { 'use strict'
// glerse: GLSL ES 3.00 -> resolved, typed IR. See README.md for the IR.
// Syntax, names and call signatures are checked; other type rules are not.

// ---- Build switches: plain constants, so that the minifier removes whatever they disable ----

// true: incorrect programs throw a SyntaxError saying what is wrong and where.
// false: no checks, for a smaller library. Incorrect or unsupported programs are undefined behaviour:
// they may give a wrong IR or throw anything. Correct programs give the same IR either way.
const STRICT = true

// Which sets of default built-ins to include in the exported `builtins`.
const BUILTINS = { es300: false, es300Vertex: false, es300Fragment: true }

// unused: leave out functions and globals that main() does not use.
// locals: treat local variables that never change as constants.
// math: use cheaper operations, e.g. x * x for pow(x, 2.).
// branches: leave out the side of an `if` that a constant condition rules out.
// Constant expressions are always replaced with their value: backends rely on it.
const OPTIMIZATIONS = { unused: true, locals: false, math: false, branches: false }

// Checks are written as `STRICT && ...` or `STRICT ? ... : ...` directly, never through a variable.

// Word/operator table. -1: qualifier, 0: reserved word, 1 and up: infix operator precedence.
const P = { __proto__: null }
;`precision const in out inout uniform layout lowp mediump highp flat smooth centroid invariant
${STRICT ? 'if else for while do switch case default return break continue discard struct true false' : ''}
,
= += -= *= /= %= &= |= ^= <<= >>=
?
||
^^
&&
|
^
&
== !=
< > <= >=
<< >>
+ -
* / %`.split`\n`.map((line, i) => line.split` `.map(w => P[w] = i - 1))

// Whitespace and comments, then one token. Both always match; at the end of input the token is ''.
const SPACE = /(?:\s+|\\\r?\n|\/\/(?:.*\\\r?\n)*.*|\/\*[^]*?\*\/)*/y
const TOKEN = /[a-z_]\w*|0x[\da-f]+u?|(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?[uf]?|#(?:\\\r?\n|\/\/.*|\/\*[^]*?\*\/|.)*|([+&|^-])\1|(?:<<|>>|[-+*/%&|^<>=!])=?|[^]?/giy

// ---- Types ----

const T = { __proto__: null, void: { kind: 'void', name: 'void' } }
const VECTORS = {}  // by base, then size
const num = (name, base, cols, rows) => {
  const type = T[name] = { kind: 'num', name, base, cols, rows }
  if (cols < 2) (VECTORS[base] ||= [])[rows] = type
  return type
}
const vec = (base, n) => VECTORS[base]?.[n]
const mat = (cols, rows) => T[`mat${cols}x${rows}`]
// Type groups for prototypes in define(), e.g. genType. Members at the same position go together.
const GROUPS = {}
const group = (name, type) => (GROUPS[name] ||= { kind: 'group', types: [] }).types.push(type)
const array = (of, size) => ({ kind: 'array', name: `${of.name}[${size}]`, of, size })

for (const base of ['float', 'int', 'uint', 'bool']) {
  const prefix = base == 'float' ? '' : base[0]
  const gen = `gen${prefix.toUpperCase()}Type`
  group(gen, num(base, base, 1, 1))
  for (const n of [2, 3, 4]) {
    const type = num(prefix + 'vec' + n, base, 1, n)
    group(gen, type)
    group(prefix + 'vec', type)
    if (!prefix) for (const rows of [2, 3, 4])
      group('mat', T[`mat${n}x${rows}`] = num('mat' + (n == rows ? n : n + 'x' + rows), base, n, rows))
  }
  if (base != 'bool') {
    group('gvec4', vec(base, 4))
    for (const dim of ['2D', '3D', 'Cube', '2DArray'])
      for (const shadow of prefix || dim == '3D' ? [''] : ['', 'Shadow']) {
        const name = prefix + 'sampler' + dim + shadow
        T[name] = { kind: 'sampler', name, base, dim, shadow: !!shadow }
        if (!shadow) group('gsampler' + dim, T[name])
      }
  }
}

// Number of scalars in a type.
const components = t => t.of ? t.size * components(t.of)
  : t.fields ? t.fields.reduce((n, f) => n + components(f.type), 0)
  : t.cols * t.rows

// Linear algebra rather than component-wise: at least one matrix and no scalar.
const isLinear = (op, l, r) => op == '*' && l.cols * r.cols > 1 && l.rows > 1 && r.rows > 1

const binaryType = (op, l, r, p = P[op]) =>
  p > 9 && p < 12 || p > 3 && p < 7 ? T.bool
  : op == ',' ? r
  : isLinear(op, l, r)
    ? l.cols < 2 ? vec(l.base, r.cols) : r.cols < 2 ? vec(l.base, l.rows) : mat(r.cols, l.rows)
  : l.rows < r.rows ? r : l

// ---- Constant expressions ----
// Values are flat arrays of numbers: vectors, then matrices by column, arrays and structs concatenated; bools are 0 or 1.

const OPERATORS = {
  '+': (a, b) => a + b, '-': (a, b) => a - b, '*': (a, b) => a * b, '/': (a, b) => a / b, '%': (a, b) => a % b,
  // The right shift is arithmetic for int and logical for uint.
  '<<': (a, b) => a << b, '>>': (a, b) => floor(a / 2 ** b), '&': (a, b) => a & b, '|': (a, b) => a | b, '^': (a, b) => a ^ b,
  '<': (a, b) => a < b, '>': (a, b) => a > b, '<=': (a, b) => a <= b, '>=': (a, b) => a >= b,
  '==': (a, b) => a == b, '!=': (a, b) => a != b,
  '&&': (a, b) => a && b, '||': (a, b) => a || b, '^^': (a, b) => !a != !b,
  // Unary operators are called with a = 0, which also covers + and -.
  '!': (a, b) => !b, '~': (a, b) => ~b
}

const { PI, abs, floor, hypot, max, min, round, sqrt } = Math
const clamp = (x, a, b) => min(max(x, a), b)
const fill = (n, f) => {
  const a = []
  for (let i = 0; i <= n - 1; i++) a.push(f(i))  // rounds n down
  return a
}
const even = x => abs(x % 1) == .5 ? 2 * round(x / 2) : round(x)
const dot = (a, b) => {
  let sum = 0
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i]
  return sum
}

// Reinterprets the bits of a float as an int and back.
const FLOAT = new Float32Array(1), INT = new Int32Array(FLOAT.buffer)
const toBits = x => (FLOAT[0] = x, INT[0])
const fromBits = x => (INT[0] = x, FLOAT[0])

const toHalf = x => {
  const sign = toBits(x) >>> 16 & 0x8000, exponent = (INT[0] >> 23 & 255) - 127, a = abs(x)
  return sign | (a != a ? 0x7e00 : a >= 65520 ? 0x7c00
    : exponent < -14 ? even(a * 2 ** 24)
    : (exponent + 14 << 10) + even(a * 2 ** (10 - exponent)))
}
const fromHalf = h => {
  const exponent = h >> 10 & 31, m = h & 1023
  return (h >> 15 ? -1 : 1) * (exponent == 31 ? m ? NaN : Infinity : exponent ? 2 ** (exponent - 25) * (1024 + m) : m * 2 ** -24)
}
const pack = f => ([x, y]) => [f(x) & 65535 | f(y) << 16]
const unpack = f => ([u]) => [f(u & 65535), f(u >>> 16)]

// Matrix without one column and row, its determinant, for square matrices.
const minor = (m, column, row) => {
  const n = sqrt(m.length)
  return m.filter((_, i) => floor(i / n) != column && i % n != row)
}
const determinant = m => m.length ? fill(sqrt(m.length), i => (i % 2 ? -1 : 1) * m[i] * determinant(minor(m, 0, i))).reduce((a, b) => a + b) : 1

// Built-in functions applied to each component.
const COMPONENTWISE = {
  radians: x => x * PI / 180, degrees: x => x * 180 / PI,
  atan: (y, x = 1) => Math.atan2(y, x),
  exp2: x => 2 ** x, inversesqrt: x => 1 / sqrt(x),
  fract: x => x - floor(x), roundEven: even, mod: (x, y) => x - y * floor(x / y),
  clamp,
  mix: (x, y, a) => a == 1 ? y : a ? x * (1 - a) + y * a : x,
  step: (edge, x) => x >= edge,
  smoothstep: (a, b, x) => (x = clamp((x - a) / (b - a), 0, 1)) * x * (3 - 2 * x),
  isnan: x => x != x, isinf: x => abs(x) == Infinity,
  floatBitsToInt: toBits, floatBitsToUint: toBits, intBitsToFloat: fromBits, uintBitsToFloat: fromBits,
  matrixCompMult: OPERATORS['*'],
  lessThan: OPERATORS['<'], lessThanEqual: OPERATORS['<='], greaterThan: OPERATORS['>'], greaterThanEqual: OPERATORS['>='],
  equal: OPERATORS['=='], notEqual: OPERATORS['!='], not: x => !x
}
for (const name of 'sin cos tan asin acos sinh cosh tanh asinh acosh atanh pow exp log log2 sqrt abs sign floor trunc round ceil min max'.split` `)
  COMPONENTWISE[name] = Math[name]
// The specification requires derivatives of constants to be 0.
for (const name of ['dFdx', 'dFdy', 'fwidth']) COMPONENTWISE[name] = () => 0

// Built-in functions applied to whole values. The result type is passed after the arguments.
const WHOLE = {
  length: a => [hypot(...a)],
  distance: (a, b) => [hypot(...a.map((x, i) => x - b[i]))],
  dot: (a, b) => [dot(a, b)],
  cross: ([a, b, c], [x, y, z]) => [b * z - y * c, c * x - z * a, a * y - x * b],
  normalize: a => {
    const length = hypot(...a)
    return a.map(x => x / length)
  },
  faceforward: (n, i, reference) => {
    const d = dot(reference, i)
    return n.map(x => d < 0 ? x : -x)
  },
  reflect: (i, n) => {
    const d = 2 * dot(n, i)
    return i.map((x, k) => x - d * n[k])
  },
  refract: (i, n, [eta]) => {
    const d = dot(n, i), k = 1 - eta * eta * (1 - d * d)
    return i.map((x, j) => k < 0 ? 0 : eta * x - (eta * d + sqrt(k)) * n[j])
  },
  outerProduct: (c, r) => r.flatMap(y => c.map(x => x * y)),
  transpose: (m, { cols, rows }) => fill(cols * rows, i => m[i % rows * cols + floor(i / rows)]),
  determinant: m => [determinant(m)],
  inverse: (m, { cols }) => {
    const d = determinant(m)
    return m.map((_, i) => {
      const c = floor(i / cols), r = i % cols
      return ((c + r) % 2 ? -1 : 1) * determinant(minor(m, r, c)) / d
    })
  },
  any: a => [a.some(x => x)], all: a => [a.every(x => x)],
  packSnorm2x16: pack(x => round(clamp(x, -1, 1) * 32767)), unpackSnorm2x16: unpack(x => clamp((x << 16 >> 16) / 32767, -1, 1)),
  packUnorm2x16: pack(x => round(clamp(x, 0, 1) * 65535)), unpackUnorm2x16: unpack(x => x / 65535),
  packHalf2x16: pack(toHalf), unpackHalf2x16: unpack(fromHalf)
}

const construct = (type, args, first) => {
  const all = [].concat(...args), { cols, rows } = type
  return all.length > 1 && !(cols > 1 && first.cols > 1) ? type.base ? all.slice(0, cols * rows) : all
    : !type.base ? all
    : fill(cols * rows, i => {
      const c = floor(i / rows), r = i % rows
      return all.length < 2 ? cols < 2 || c == r ? all[0] : 0
        : c < first.cols && r < first.rows ? all[c * first.rows + r] : c == r
    })
}

// Whether the operands of an expression fit, so that its value can be computed. The parser does not check types, so
// expressions that do not fit are left for backends to report.
const fits = e => {
  const { kind, op, type, left, right, arg, args, test, then } = e
  if (kind == 'binary') {
    const l = left.type, r = right.type, p = P[op], ints = /int/.test(l.base)
    return p == 10 ? l.name == r.name
      : !l.cols || !r.cols ? false
      : p < 7 ? l.name == 'bool' && r.name == 'bool'
      : p == 11 ? l.name == r.name && l.rows * l.cols == 1 && l.base != 'bool'
      : p == 12 ? ints && /int/.test(r.base) && r.cols < 2 && l.cols < 2 && (r.rows < 2 || r.rows == l.rows)
      : l.base == r.base && (ints || p > 12 && op != '%' && l.base != 'bool') && (isLinear(op, l, r) ? (l.cols > 1 ? l.cols : l.rows) == r.rows
        : l.rows * l.cols < 2 || r.rows * r.cols < 2 || l.cols == r.cols && l.rows == r.rows)
  }
  if (kind == 'unary') return op == '!' ? arg.type.name == 'bool' : op == '~' ? /int/.test(arg.type.base) : arg.type.cols && arg.type.base != 'bool'
  if (kind == 'cond') return test.type.name == 'bool' && then.type.name == e.else.type.name
  if (kind != 'construct') return true
  if (!type.cols) return args.length == (type.size || type.fields.length)
  // Components in order, where the last argument may have some left over, or one scalar, or one matrix for a matrix.
  const n = args.reduce((n, a) => n + components(a.type), 0), first = args[0].type
  return args.every(a => a.type.cols) && (n >= type.cols * type.rows && n - components(args.at(-1).type) < type.cols * type.rows
    || !args[1] && (n == 1 || type.cols > 1 && first.cols > 1))
}

// Returns the value of an expression, undefined if it is not a constant expression, or null if it is one but its value
// is not known here: it uses a caller-defined built-in, or its operands do not fit.
const fold = e => {
  const { kind, op, type, fn } = e
  const convert = x => type.base == 'float' ? Math.fround(x) : type.base == 'bool' ? +!!x : type.base == 'uint' ? x >>> 0 : x | 0
  if (kind == 'const') return [].concat(e.value).map(convert)
  if (kind == 'ref') return !(e.ref.quals.const && (e.ref.init || e.ref.builtin))
    ? OPTIMIZATIONS.locals ? known.get(e.ref) : undefined
    : e.ref.value
  if (kind == 'assign' || op == ',' || fn && !fn.builtin) return
  const nodes = e.args || (kind == 'binary' ? [e.left, e.right] : kind == 'cond' ? [e.test, e.then, e.else]
    : kind == 'index' ? [e.object, e.index] : [e.arg || e.object]), args = []
  for (const node of nodes) {
    const v = fold(node)
    if (!v && v !== null) return
    args.push(v)
  }
  // In #if, where scope is null, operators work on ints as in C.
  if (args.includes(null) || STRICT && scope && !fits(e)) return null
  const [a, b, c] = args, n = components(type)
  // min() and max() would give NaN for a third argument that is undefined.
  const each = (f, a, b, c) => fill(n, i => {
    const at = a => a && a[a.length > 1 ? i : 0]
    return c ? f(at(a), at(b), at(c)) : f(at(a), at(b))
  })
  let v
  if (kind == 'unary') v = each(OPERATORS[op], [0], a)
  else if (kind == 'binary') {
    if (P[op] == 10) v = [a.every((x, i) => x == b[i]) == (op == '==')]
    else if (isLinear(op, e.left.type, e.right.type)) {
      const inner = e.right.type.rows, rows = a.length / inner
      v = fill(n, i => {
        let sum = -0  // keeps the sign of a zero
        for (let k = 0; k < inner; k++) sum += a[k * rows + i % rows] * b[floor(i / rows) * inner + k]
        return sum
      })
    }
    else v = each(op == '*' && type.base != 'float' ? Math.imul : OPERATORS[op], a, b)
  }
  else if (kind == 'cond') v = a[0] ? b : c
  else if (kind == 'swizzle') v = e.indices.map(i => a[i])
  else if (kind == 'index') v = a.slice(b[0] * n, (b[0] + 1) * n)
  else if (kind == 'field') {
    const from = components({ fields: e.object.type.fields.slice(0, e.index) })
    v = a.slice(from, from + n)
  }
  else if (kind == 'construct') v = construct(type, args, e.args[0].type)
  // Caller-defined functions may share a name with one of these, but are never evaluated.
  else if (STRICT ? !(LANGUAGE.scope[fn.name] || []).includes(fn) && !/^(dFd[xy]|fwidth)$/.test(fn.name)
    : !Object.values(inferred).includes(fn)) return null
  else v = WHOLE[fn.name] ? WHOLE[fn.name](...args, type) : each(COMPONENTWISE[fn.name], a, b, c)
  return type.base ? v.map(convert) : v
}

// Value of an expression that has to be a constant integer.
const foldInteger = e => {
  const v = fold(e)
  if (STRICT && !(v && e.type.rows == 1 && /int/.test(e.type.base))) fail('Expected a constant integer')
  return v[0]
}

// ---- Preprocessor and token stream ----

let src, pos, start, tok
let queue   // pending macro-expanded tokens, last one first; functions are run when reached
let macros, scope, undo, out
let expanding   // macros currently being expanded
let defining    // true inside define()
let usesOf      // Map of functions and globals to the Set of those they use
let uses        // the Set for the current one
let written     // Set of variables that are assigned to
let known       // Map of other local variables to their constant value

const fail = (message = `Unexpected ${tok ? `'${tok}'` : 'end of input'}`) => {
  const lines = src.slice(0, start).split`\n`
  throw SyntaxError(`${message} at ${lines.length}:${lines.pop().length + 1}`)
}

const raw = () => {
  // Every loop reads tokens, so failing on the second read past the end is enough for the parser to terminate.
  if (!STRICT && pos > src.length) throw Error()
  let c
  while ((c = src.charCodeAt(pos)) == 32 || c == 10) pos++
  // Only a slash, a backslash, or anything that is not printable ASCII can start more of it.
  if (!(c > 32 && c < 127 && c != 47 && c != 92)) {
    SPACE.lastIndex = pos
    SPACE.test(src)
    pos = SPACE.lastIndex
  }
  TOKEN.lastIndex = start = pos
  TOKEN.test(src)
  const t = src.slice(start, pos = TOKEN.lastIndex)
  if (!STRICT && !t) pos++
  return t
}
const pull = () => queue.length ? queue.pop() : raw()
const tokens = s => s.match(TOKEN).filter(t => t.trim())

// Splits '#name rest', dropping comments and line continuations.
const directive = t => /^#\s*(\w*)\s*(.*)/.exec(t.replace(/\\\r?\n|\/\/.*|\/\*[^]*?\*\//g, ' '))

const test = (name, rest) => {
  if (/def$/.test(name)) return !macros[rest.trim()] == (name == 'ifndef')
  // The '' stops the expression parser; a null scope makes unknown names 0.
  queue = ['', ...tokens(rest.replace(/\bdefined\s*(?:\(\s*(\w+)\s*\)|(\w+))/g, (_, a, b) => macros[a || b] ? 1 : 0)).reverse()]
  const saved = scope
  scope = null
  next()
  const value = fold(expr(0))
  if (STRICT && (tok || !value)) fail()
  scope = saved
  queue = []
  return value[0]
}

// Skips to the branch of the current #if to use next, or past its #endif.
const skipGroup = done => {
  for (let depth = 0; ;) {
    const t = tok = raw()
    if (STRICT && !t) fail()
    if (t[0] == '#') {
      const [, name, rest] = directive(t)
      if (/^if/.test(name)) depth++
      else if (name == 'endif') { if (!depth--) return }
      else if (!depth && !done && (name == 'else' || name == 'elif' && test(name, rest))) return
    }
  }
}

const preprocess = () => {
  const [, name, rest] = directive(tok)
  if (name == 'define') {
    const [, id, , params, body] = /^(\w+)(\((.*?)\))?(.*)/.exec(STRICT && !/^\w/.test(rest) ? fail() : rest)
    macros[id] = { params: params?.split(',').map(s => s.trim()), body: tokens(body) }
  }
  else if (name == 'undef') macros[rest.trim()] = undefined
  else if (/^if/.test(name)) test(name, rest) || skipGroup()
  else if (/^el(se|if)$/.test(name)) skipGroup(1)
  else if (STRICT && !/^(endif|extension|pragma|line|version\s*300\s+es\s*$|$)/.test(name + rest)) fail()
}

// Returns false if `tok` is a function-like macro that is not being called.
const expand = m => {
  const args = [[]]
  let t, depth = 0
  if (m.params) {
    while ((t = pull()).call) t()
    if (t != '(') return queue.push(t), false
    while ((t = pull()) !== ')' || depth--) {
      if (STRICT && t === '') fail()
      if (t === '(') depth++
      if (t === ',' && !depth) args.push([])
      else args.at(-1).push(t)
    }
  }
  // A macro is off within its own expansion, but not within its arguments.
  const on = () => expanding.delete(m), off = () => expanding.add(m)
  queue.push(on)
  for (let j = m.body.length; j--;) {
    const w = m.body[j], i = m.params ? m.params.indexOf(w) : -1
    if (i < 0) queue.push(w)
    else {
      const a = STRICT ? args[i] || fail() : args[i]
      queue.push(off)
      for (let k = a.length; k--;) queue.push(a[k])
      queue.push(on)
    }
  }
  return off()
}

// Advances `tok` to the next preprocessed token and returns the previous one.
const next = () => {
  const previous = tok
  for (let m; ;) {
    tok = pull()
    if (typeof tok != 'string') tok()
    else if (tok[0] == '#') preprocess()
    else if (tok < '0' || !(m = macros[tok]) || expanding.has(m) || !expand(m)) return previous
  }
}

// ---- Parser ----

const skip = t => tok == t && (next(), true)
// Without checks these just advance. Using `next` itself would stop terser from dropping the arguments.
const eat = STRICT ? t => tok == t ? next() : fail() : () => next()
const word = STRICT ? () => {
  const c = tok.charCodeAt(0) | 32  // lower case
  return (c < 97 || c > 122) && tok[0] != '_' || P[tok] <= 0 ? fail() : next()
} : () => next()

const declare = (name, value) => {
  undo.push(name, scope[name])
  scope[name] = value
}
const scoped = f => {
  const mark = undo.length, result = f()
  while (undo.length > mark) {
    const old = undo.pop()
    scope[undo.pop()] = old
  }
  return result
}

const isType = s => s && s.kind && !s.type
const peek = () => {
  const t = next(), following = tok
  queue.push(tok)
  tok = t
  return following
}

const list = item => {
  const a = []
  eat('(')
  if (!skip(')')) {
    do a.push(item(1)); while (skip(','))
    eat(')')
  }
  return a
}
const paren = () => {
  eat('(')
  const e = expr(0)
  eat(')')
  return e
}

const constant = (type, value) => ({ kind: 'const', type, value })
const variable = (name, type, quals, init = null) => ({ kind: 'var', name, type, quals, init, value: null, builtin: defining })
const fieldOf = (object, f) => ({ kind: 'field', type: f.type, object, name: f.name, index: object.type.fields.indexOf(f) })
const reference = ref => {
  if (OPTIMIZATIONS.unused) uses.add(ref)
  return { kind: 'ref', type: ref.type, ref }
}
const root = e => e.object ? root(e.object) : e.ref
const assign = (target, op, value, post) => {
  if (OPTIMIZATIONS.locals) written.add(root(target))
  return { kind: 'assign', type: target.type, op, target, value, post }
}
const step = (target, op, post) => assign(target, op[0], constant(T[target.type.base], 1), post)

const member = object => {
  const { kind, base, size, fields } = object.type
  const name = word()
  if (fields) {
    const f = fields.find(f => f.name == name)
    return STRICT && !f ? fail(`No field '${name}'`) : fieldOf(object, f)
  }
  if (size && name == 'length') return eat('('), eat(')'), constant(T.int, size)
  const indices = [...name].map(c => 'xyzwrgbastpq'.indexOf(c) % 4)
  if (STRICT && (kind != 'num' || object.type.cols > 1 || !/^([xyzw]{1,4}|[rgba]{1,4}|[stpq]{1,4})$/.test(name)
    || indices.some(i => i >= object.type.rows))) fail(`No field '${name}'`)
  return { kind: 'swizzle', type: vec(base, name.length), object, indices }
}

// Without checks, built-in functions are not declared. Their result type follows from the name and arguments, and
// their parameters are taken from the arguments. This has to agree with the declarations used by the strict build.
const resultType = (name, args) => {
  const t = args[0].type, is = re => re.test(name)
  return is(/^tex/)
    ? is(/Size$/) ? vec('int', /3D|Array/.test(t.name) ? 3 : 2) : t.shadow ? T.float : vec(t.base, 4)
    : is(/^(length|distance|dot|determinant)$/) ? T.float
    : is(/^a(ny|ll)$/) ? T.bool
    : is(/^(isnan|isinf|less|greater|equal|notE)/) ? vec('bool', t.rows)
    : is(/step$/) ? args.at(-1).type
    : is(/BitsTo/) ? vec(name.split`To`[1].toLowerCase(), t.rows)
    : is(/^pack/) ? T.uint
    : is(/^unpack/) ? T.vec2
    : is(/^transpose$/) ? mat(t.rows, t.cols)
    : is(/^outerP/) ? mat(args[1].type.rows, t.rows)
    : t
}
const inferred = {}
const inferBuiltin = (name, args) => inferred[name + args.map(a => a.type.name)] ||= {
  kind: 'function', name, type: resultType(name, args),
  params: args.map((a, i) => ({ ...variable('', a.type, name == 'modf' && i ? { out: true } : {}), builtin: true })),
  body: null, builtin: true
}

// Whether evaluating an expression a second time costs nothing.
const isPlain = e => e.ref || /^(swizzle|field)$/.test(e.kind) && isPlain(e.object)

// The value shared by all components of a constant expression, otherwise NaN.
const uniformValue = e => {
  const v = fold(e)
  return v && v.every(x => x == v[0]) ? v[0] : NaN
}

const cheaper = e => {
  const { kind, type, op, fn, args, left, right } = e
  if (fn && fn.name == 'pow' && isPlain(args[0]) && (STRICT ? LANGUAGE.scope.pow : Object.values(inferred)).includes(fn)) {
    const [x, y] = args, n = uniformValue(y)
    if (/^[2-5]$/.test(n)) return Array(n - 1).fill(x).reduce((left, right) => ({ kind: 'binary', type, op: '*', left, right }), x)
  }
  if (kind == 'binary' && type.kind == 'num' && !isLinear(op, left.type, right.type)) {
    const a = uniformValue(left), b = uniformValue(right)
    const neutral = /[*/]/.test(op) ? 1 : /^[+-]/.test(op) ? 0 : NaN
    if (b == neutral && left.type == type) return left
    if (a == neutral && right.type == type && /[*+]/.test(op)) return right
    // Only where the reciprocal is well within the range of a float.
    if (op == '/' && type.base == 'float' && right.type.rows == 1 && abs(Math.log10(abs(b))) < 30)
      return { ...e, op: '*', right: constant(T.float, Math.fround(1 / b)) }
  }
  return e
}

// An expression of a number type whose value is known becomes a `const` node, also if the value is not finite.
// Operands were simplified before, so only those that are constants can give a value. Chains of `.`, `[]` and
// variables are simplified as a whole, and so are evaluated.
const isConst = e => e.kind == 'const'
const simplify = e => {
  const { kind, type } = e
  const v = kind != 'const' && type.cols && (kind == 'binary' ? isConst(e.left) && isConst(e.right) : kind == 'unary' ? isConst(e.arg)
    : kind == 'cond' ? isConst(e.test) && isConst(e.then) && isConst(e.else) : !e.args || e.args.every(isConst)) && fold(e)
  return v ? constant(type, type.rows * type.cols > 1 ? v : type.base == 'bool' ? !!v[0] : v[0]) : OPTIMIZATIONS.math ? cheaper(e) : e
}

const primary = () => {
  if (tok == '(') return paren()
  const c = tok.charCodeAt(0)
  if (c > 47 && c < 58 || c == 46 && tok[1]) {  // a digit, or a dot and a digit
    const t = next()
    if (!/^(0x.*|\d+)u?$/i.test(t)) return constant(T.float, parseFloat(t))
    const int = parseInt(t, /^0\d/.test(t) ? 8 : 0)  // radix 0 detects hex
    return /u$/i.test(t) ? constant(T.uint, int >>> 0)
      : constant(T.int, int | 0)
  }
  if (tok == 'true' || tok == 'false') return constant(T.bool, next() == 'true')
  const name = word()
  if (!scope) return constant(T.int, 0)
  const s = scope[name]
  if (isType(s)) {
    let type = dims(s)
    const args = list(expr)
    if (STRICT && !args[0]) fail(`No arguments for '${type.name}'`)
    if (type.size === 0) type = array(type.of, args.length)
    return { kind: 'construct', type, args }
  }
  if (tok == '(') {
    const args = list(expr)
    const fn = s && s.find && s.find(f => matches(f.params, args)) || !STRICT && inferBuiltin(name, args)
    if (STRICT && !fn) fail(`Undefined '${name}(${args.map(a => a.type.name).join(', ')})'`)
    if (OPTIMIZATIONS.unused) uses.add(fn)
    if (OPTIMIZATIONS.locals) fn.params.map((p, i) => (p.quals.out || p.quals.inout) && written.add(root(args[i])))
    return { kind: 'call', type: fn.type, fn, args }
  }
  if (STRICT && (!s || s.find)) fail(`Undefined '${name}'`)
  return s.kind == 'var' ? reference(s) : s
}

const unary = () => {
  if (tok == '-' || tok == '+' || tok == '!' || tok == '~' || tok == '++' || tok == '--') {
    const op = next(), arg = unary()
    return op[1] ? step(arg, op, false) : simplify({ kind: 'unary', type: arg.type, op, arg })
  }
  let e = primary()
  for (;;) {
    if (skip('.')) e = member(e)
    else if (skip('[')) {
      const t = e.type, index = expr(0)
      if (STRICT) {
        const i = fold(index)
        if (i && !(i[0] >= 0 && i[0] < (t.size || (t.cols > 1 ? t.cols : t.rows)))) fail(`Index ${i[0]} out of range`)
      }
      e = { kind: 'index', type: t.of || vec(t.base, t.cols > 1 ? t.rows : 1), object: e, index }
      eat(']')
    }
    else if (tok == '++' || tok == '--') e = step(e, next(), true)
    else return simplify(e)
  }
}

// Parses operators binding tighter than `min`: 0 is a full expression, 1 excludes the comma.
const expr = min => {
  let left = unary(), p
  while ((p = P[tok]) > min) {
    const op = next()
    if (p == 2) left = assign(left, op.slice(0, -1), expr(1), false)
    else if (p == 3) {
      const then = expr(0)
      eat(':')
      left = simplify({ kind: 'cond', type: then.type, test: left, then, else: expr(1) })
    }
    else {
      const right = expr(p)
      left = simplify({ kind: 'binary', type: binaryType(op, left.type, right.type), op, left, right })
    }
  }
  return left
}

const matches = (a, b) => {
  let i = a.length
  if (i != b.length) return false
  while (i--) if (a[i].type.name != b[i].type.name) return false
  return true
}

const dims = type => {
  if (!skip('[')) return type
  if (STRICT && type.of) fail('Array of arrays')
  const unsized = tok == ']', size = unsized ? 0 : foldInteger(expr(0))
  if (STRICT && !unsized && !(size > 0)) fail('Invalid array size')
  eat(']')
  return STRICT ? dims(array(type, size)) : array(type, size)  // dims() rejects a second dimension
}

const qualifiers = () => {
  const q = {}
  while (P[tok] < 0) {
    const w = next()
    if (w == 'layout') list(() => {
      const key = next()
      q[key] = skip('=') ? foldInteger(expr(1)) : true
    })
    else q[w] = true
  }
  return q
}

// `block`: this is a uniform block, as opposed to a struct type.
const struct = (name, block = false) => {
  const fields = [], type = { kind: 'struct', name, fields, block, builtin: defining }
  eat('{')
  while (!skip('}')) {
    const quals = qualifiers(), t = typeSpec()
    do fields.push({ name: word(), type: dims(t), quals }); while (skip(','))
    eat(';')
  }
  out.structs.push(type)
  return type
}

const typeSpec = () => {
  if (skip('struct')) {
    const name = tok == '{' ? '' : word(), type = struct(name)
    declare(name, type)
    return type
  }
  return STRICT && !isType(scope[tok]) ? fail() : dims(scope[next()])
}

const param = () => {
  const quals = qualifiers(), type = typeSpec()
  return variable(tok == ',' || tok == ')' ? '' : word(), dims(type), quals)
}

// Simplifies statements and expressions again, once it is known which variables never change.
const propagate = x => {
  if (Array.isArray(x)) return x.flatMap(propagate)
  if (!x || typeof x != 'object') return x
  const { kind } = x
  if (OPTIMIZATIONS.branches && (kind == 'if' || kind == 'cond')) {
    const test = x.test = propagate(x.test)
    if (test.kind == 'const') {
      const taken = propagate(test.value ? x.then : x.else)
      return kind == 'cond' ? taken : taken.length ? { kind: 'block', body: taken } : []
    }
  }
  for (const key in x) if (!/^(type|ref|fn|quals)$/.test(key)) x[key] = propagate(x[key])
  if (kind == 'var') {
    const v = x.init && !written.has(x) && fold(x.init)
    if (v) known.set(x, v)
    // All uses of a scalar have been replaced by its value.
    return v && x.type.base && v.length < 2 ? [] : x
  }
  const e = x.type ? simplify(x) : x
  if (OPTIMIZATIONS.unused && (e.ref || e.fn)) uses.add(e.ref || e.fn)
  return e
}

const func = (name, type) => {
  const params = list(param).filter(p => p.type != T.void)
  const existing = scope[name]
  if (STRICT && existing && (!existing.find || existing[0].builtin && !defining)) fail(`Cannot redefine '${name}'`)
  const overload = (type, params) => {
    let fn = scope[name] && scope[name].find(f => matches(f.params, params))
    if (!fn) scope[name] = [...scope[name] || [], fn = { kind: 'function', name, type, params, body: null, builtin: defining }]
    return fn
  }
  const generic = [type, ...params.map(p => p.type)].find(t => t.types)
  if (generic) {
    generic.types.map((_, i) => {
      const pick = t => t.types ? t.types[i] : t
      overload(pick(type), params.map(p => ({ ...p, type: pick(p.type) })))
    })
    return eat(';')
  }
  const fn = overload(type, params)
  if (skip(';')) return
  fn.params = params
  if (OPTIMIZATIONS.unused) usesOf.set(fn, uses = new Set)
  scoped(() => {
    params.map(p => declare(p.name, p))
    fn.body = block()
    if (OPTIMIZATIONS.locals) {
      if (OPTIMIZATIONS.unused) usesOf.set(fn, uses = new Set)
      fn.body = propagate(fn.body)
    }
  })
  out.functions.push(fn)
}

// Parses a variable after its name. Globals and `const` variables need constant initializers.
const declarator = (name, type, quals, global) => {
  const v = variable(name, dims(type), quals)
  if (OPTIMIZATIONS.unused && global) usesOf.set(v, uses = new Set)
  if (skip('=')) {
    v.init = expr(1)
    if (v.type.size === 0) v.type = v.init.type
    if (global || quals.const) {
      v.value = fold(v.init)
      if (STRICT && v.value === undefined) fail(`Initializer of '${name}' is not constant`)
    }
  }
  else if (STRICT && !defining && (quals.const || v.type.size === 0)) fail(`Missing initializer for '${name}'`)
  declare(name, v)
  return v
}

// Parses a declaration, adding its variables to `to`.
const declaration = to => {
  const quals = qualifiers()
  if (skip(';')) return
  let type = scope[tok]
  if (quals.invariant && type && type.quals) {  // invariant gl_Position;
    do {
      const name = word(), v = scope[name]
      if (STRICT && !(v && v.quals)) fail(`Undefined '${name}'`)
      // Built-ins are shared between parses, so they are replaced rather than changed.
      if (v.builtin && !defining) declare(name, { ...v, quals: { ...v.quals, ...quals } })
      else Object.assign(v.quals, quals)
    } while (skip(','))
    return eat(';')
  }
  if (!type && tok != 'struct' && quals.uniform) {
    type = struct(word(), true)
    if (tok == ';') {
      const block = variable('', type, quals)
      to.push(block)
      type.fields.map(f => declare(f.name, fieldOf(reference(block), f)))
    }
  }
  else type = typeSpec()
  if (skip(';')) return
  do {
    const name = word()
    if (tok == '(' && to == out.globals) return func(name, type)
    to.push(declarator(name, type, quals, to == out.globals))
  } while (skip(','))
  eat(';')
}

const block = () => {
  const body = []
  eat('{')
  while (!skip('}')) statement(body)
  return body
}

// A nested statement as an array, without an extra level for braces.
const nested = () => scoped(() => {
  if (tok == '{') return block()
  const body = []
  statement(body)
  return body
})

const isDeclaration = () => P[tok] < 0 || tok == 'struct' || isType(scope[tok]) && peek() != '('

// Parses a loop condition. `bool b = f()` becomes `bool b = f(); if (!b) break;` at the start of the body.
const condition = prelude => {
  if (!isDeclaration()) return expr(0)
  const quals = qualifiers(), type = typeSpec(), v = declarator(word(), type, quals)
  if (STRICT && !v.init) fail()
  prelude.push(v, {
    kind: 'if', test: { kind: 'unary', type: T.bool, op: '!', arg: reference(v) }, then: [{ kind: 'break' }], else: []
  })
  return null
}

// Parses a nested statement that never runs, so what it uses does not count.
const ignored = () => {
  const saved = uses
  uses = new Set
  nested()
  uses = saved
  return []
}

const statement = to => {
  const kind = tok
  if (kind == '{') to.push({ kind: 'block', body: nested() })
  else if (isDeclaration()) declaration(to)
  else if (skip(';'));
  else if (skip('if')) {
    const test = paren()
    if (OPTIMIZATIONS.branches && test.kind == 'const') {
      const then = test.value ? nested() : ignored(), other = skip('else') ? test.value ? ignored() : nested() : []
      if (then.length + other.length) to.push({ kind: 'block', body: [...then, ...other] })
    }
    else to.push({ kind, test, then: nested(), else: skip('else') ? nested() : [] })
  }
  else if (skip('for')) scoped(() => {
    const init = [], prelude = []
    eat('(')
    statement(init)
    const test = tok == ';' ? null : condition(prelude)
    eat(';')
    const update = tok == ')' ? null : expr(0)
    eat(')')
    to.push({ kind, init, test, update, body: [...prelude, ...nested()] })
  })
  else if (skip('while')) scoped(() => {
    const prelude = []
    eat('(')
    const test = condition(prelude)
    eat(')')
    to.push({ kind: 'for', init: [], test, update: null, body: [...prelude, ...nested()] })
  })
  else if (skip('switch')) scoped(() => {
    const value = paren(), cases = []
    let body
    eat('{')
    while (!skip('}')) {
      const isCase = skip('case')
      if (isCase || skip('default')) {
        cases.push({ test: isCase ? foldInteger(expr(0)) : null, body: body = [] })
        eat(':')
      }
      else statement(STRICT ? body || fail() : body)
    }
    to.push({ kind, value, cases })
  })
  else {
    if (skip('do')) {
      const body = nested()
      eat('while')
      to.push({ kind, body, test: paren() })
    }
    else if (skip('return')) to.push({ kind, value: tok == ';' ? null : expr(0) })
    else if (kind == 'break' || kind == 'continue' || kind == 'discard') to.push({ kind: next() })
    else to.push(expr(0))
    eat(';')
  }
}

// Parses `source` on top of the names and macros in `base`.
const run = (source, base, define) => {
  src = source
  pos = start = 0
  queue = []
  undo = []
  if (OPTIMIZATIONS.locals) {
    written = new Set
    known = new Map
  }
  if (OPTIMIZATIONS.unused) {
    usesOf = new Map
    uses = new Set
  }
  expanding = new Set
  defining = define
  macros = { __proto__: base.macros }
  scope = { __proto__: base.scope }
  if (define) Object.assign(scope, GROUPS)
  out = { structs: [], globals: [], functions: [] }
  next()
  while (tok) declaration(out.globals)
  if (define) for (const name in GROUPS) delete scope[name]
  const main = OPTIMIZATIONS.unused && !define && out.functions.find(f => f.name == 'main')
  if (main) {
    const used = new Set([main])
    // Iterating over a Set includes what is added to it on the way.
    for (const x of used) if (usesOf.has(x)) usesOf.get(x).forEach(y => used.add(y))
    out.functions = out.functions.filter(f => used.has(f))
    out.globals = out.globals.filter(v => used.has(v) || v.quals.in || v.quals.out || v.quals.uniform)
  }
  return out
}

// Creates a set of built-ins from GLSL declarations, optionally extending another set.
const define = (source, base = LANGUAGE) => {
  run(source, base, true)
  return { scope, macros }
}

const parse = (source, builtins = LANGUAGE) => run(source, builtins, false)

// protos('sin cos', 'genType(genType)') -> 'genType sin(genType);genType cos(genType);'
const protos = (names, ...signatures) => names.split(' ').map(name =>
  signatures.map(s => s.replace('(', ` ${name}(`) + ';').join('')).join('')

// Functions that can be used in constant expressions are part of the language. Their values are in COMPONENTWISE and WHOLE.
// Functions are only declared in the strict build, see resultType.
const LANGUAGE = define(!STRICT ? '' : [
  protos('radians degrees sin cos tan asin acos atan sinh cosh tanh asinh acosh atanh exp log exp2 log2 sqrt inversesqrt abs sign floor trunc round roundEven ceil fract normalize', 'genType(genType)'),
  protos('abs sign', 'genIType(genIType)'),
  protos('atan pow mod reflect', 'genType(genType,genType)'),
  protos('mod', 'genType(genType,float)'),
  protos('modf', 'genType(genType,out genType)'),
  protos('min max', 'genType(genType,genType)', 'genType(genType,float)', 'genIType(genIType,genIType)', 'genIType(genIType,int)',
    'genUType(genUType,genUType)', 'genUType(genUType,uint)'),
  protos('clamp', 'genType(genType,genType,genType)', 'genType(genType,float,float)', 'genIType(genIType,genIType,genIType)',
    'genIType(genIType,int,int)', 'genUType(genUType,genUType,genUType)', 'genUType(genUType,uint,uint)'),
  protos('mix', 'genType(genType,genType,genType)', 'genType(genType,genType,float)', 'genType(genType,genType,genBType)'),
  protos('step', 'genType(genType,genType)', 'genType(float,genType)'),
  protos('smoothstep', 'genType(genType,genType,genType)', 'genType(float,float,genType)'),
  protos('isnan isinf', 'genBType(genType)'),
  protos('floatBitsToInt', 'genIType(genType)'),
  protos('floatBitsToUint', 'genUType(genType)'),
  protos('intBitsToFloat', 'genType(genIType)'),
  protos('uintBitsToFloat', 'genType(genUType)'),
  protos('packSnorm2x16 packUnorm2x16 packHalf2x16', 'uint(vec2)'),
  protos('unpackSnorm2x16 unpackUnorm2x16 unpackHalf2x16', 'vec2(uint)'),
  protos('length', 'float(genType)'),
  protos('distance dot', 'float(genType,genType)'),
  protos('cross', 'vec3(vec3,vec3)'),
  protos('faceforward', 'genType(genType,genType,genType)'),
  protos('refract', 'genType(genType,genType,float)'),
  protos('matrixCompMult', 'mat(mat,mat)'),
  ...[2, 3, 4].map(c => [2, 3, 4].map(r =>
    protos('outerProduct', `mat${c}x${r}(vec${r},vec${c})`) + protos('transpose', `mat${c}x${r}(mat${r}x${c})`)).join``
    + protos('determinant', `float(mat${c})`) + protos('inverse', `mat${c}(mat${c})`)),
  protos('lessThan lessThanEqual greaterThan greaterThanEqual equal notEqual', 'bvec(vec,vec)', 'bvec(ivec,ivec)', 'bvec(uvec,uvec)'),
  protos('equal notEqual', 'bvec(bvec,bvec)'),
  protos('any all', 'bool(bvec)'),
  protos('not', 'bvec(bvec)')
].flat().join`\n`, { scope: T, macros: { __proto__: null } })

// ---- GLSL ES 3.00 built-ins: constants, textures and stages ----

// '?' is an optional bias, which only fragment shaders have.
const biased = bias => [
  protos('texture', 'gvec4(gsampler2D,vec2?)', 'gvec4(gsampler3D,vec3?)', 'gvec4(gsamplerCube,vec3?)', 'gvec4(gsampler2DArray,vec3?)',
    'float(sampler2DShadow,vec3?)', 'float(samplerCubeShadow,vec4?)'),
  protos('textureProj', 'gvec4(gsampler2D,vec3?)', 'gvec4(gsampler2D,vec4?)', 'gvec4(gsampler3D,vec4?)', 'float(sampler2DShadow,vec4?)'),
  protos('textureOffset', 'gvec4(gsampler2D,vec2,ivec2?)', 'gvec4(gsampler3D,vec3,ivec3?)', 'gvec4(gsampler2DArray,vec3,ivec2?)',
    'float(sampler2DShadow,vec3,ivec2?)'),
  protos('textureProjOffset', 'gvec4(gsampler2D,vec3,ivec2?)', 'gvec4(gsampler2D,vec4,ivec2?)', 'gvec4(gsampler3D,vec4,ivec3?)',
    'float(sampler2DShadow,vec4,ivec2?)')
].join``.replaceAll('?', bias)

const es300Source = () => [
  `#define GL_ES 1
#define GL_FRAGMENT_PRECISION_HIGH 1
#define __VERSION__ 300
struct gl_DepthRangeParameters { highp float near, far, diff; };
uniform gl_DepthRangeParameters gl_DepthRange;
const mediump int gl_MaxVertexAttribs = 16, gl_MaxVertexUniformVectors = 256, gl_MaxVertexOutputVectors = 16,
  gl_MaxFragmentInputVectors = 15, gl_MaxVertexTextureImageUnits = 16, gl_MaxCombinedTextureImageUnits = 32,
  gl_MaxTextureImageUnits = 16, gl_MaxFragmentUniformVectors = 224, gl_MaxDrawBuffers = 4,
  gl_MinProgramTexelOffset = -8, gl_MaxProgramTexelOffset = 7;`,
  ...!STRICT ? [] : [
    biased(''),
    protos('texture', 'float(sampler2DArrayShadow,vec4)'),
    protos('textureSize', 'ivec2(gsampler2D,int)', 'ivec3(gsampler3D,int)', 'ivec2(gsamplerCube,int)', 'ivec3(gsampler2DArray,int)',
      'ivec2(sampler2DShadow,int)', 'ivec2(samplerCubeShadow,int)', 'ivec3(sampler2DArrayShadow,int)'),
    protos('textureLod', 'gvec4(gsampler2D,vec2,float)', 'gvec4(gsampler3D,vec3,float)', 'gvec4(gsamplerCube,vec3,float)',
      'gvec4(gsampler2DArray,vec3,float)', 'float(sampler2DShadow,vec3,float)'),
    protos('textureLodOffset', 'gvec4(gsampler2D,vec2,float,ivec2)', 'gvec4(gsampler3D,vec3,float,ivec3)',
      'gvec4(gsampler2DArray,vec3,float,ivec2)', 'float(sampler2DShadow,vec3,float,ivec2)'),
    protos('textureProjLod', 'gvec4(gsampler2D,vec3,float)', 'gvec4(gsampler2D,vec4,float)', 'gvec4(gsampler3D,vec4,float)',
      'float(sampler2DShadow,vec4,float)'),
    protos('textureProjLodOffset', 'gvec4(gsampler2D,vec3,float,ivec2)', 'gvec4(gsampler2D,vec4,float,ivec2)',
      'gvec4(gsampler3D,vec4,float,ivec3)', 'float(sampler2DShadow,vec4,float,ivec2)'),
    protos('texelFetch', 'gvec4(gsampler2D,ivec2,int)', 'gvec4(gsampler3D,ivec3,int)', 'gvec4(gsampler2DArray,ivec3,int)'),
    protos('texelFetchOffset', 'gvec4(gsampler2D,ivec2,int,ivec2)', 'gvec4(gsampler3D,ivec3,int,ivec3)', 'gvec4(gsampler2DArray,ivec3,int,ivec2)'),
    protos('textureGrad', 'gvec4(gsampler2D,vec2,vec2,vec2)', 'gvec4(gsampler3D,vec3,vec3,vec3)', 'gvec4(gsamplerCube,vec3,vec3,vec3)',
      'gvec4(gsampler2DArray,vec3,vec2,vec2)', 'float(sampler2DShadow,vec3,vec2,vec2)', 'float(samplerCubeShadow,vec4,vec3,vec3)',
      'float(sampler2DArrayShadow,vec4,vec2,vec2)'),
    protos('textureGradOffset', 'gvec4(gsampler2D,vec2,vec2,vec2,ivec2)', 'gvec4(gsampler3D,vec3,vec3,vec3,ivec3)',
      'gvec4(gsampler2DArray,vec3,vec2,vec2,ivec2)', 'float(sampler2DShadow,vec3,vec2,vec2,ivec2)', 'float(sampler2DArrayShadow,vec4,vec2,vec2,ivec2)'),
    protos('textureProjGrad', 'gvec4(gsampler2D,vec3,vec2,vec2)', 'gvec4(gsampler2D,vec4,vec2,vec2)', 'gvec4(gsampler3D,vec4,vec3,vec3)',
      'float(sampler2DShadow,vec4,vec2,vec2)'),
    protos('textureProjGradOffset', 'gvec4(gsampler2D,vec3,vec2,vec2,ivec2)', 'gvec4(gsampler2D,vec4,vec2,vec2,ivec2)',
      'gvec4(gsampler3D,vec4,vec3,vec3,ivec3)', 'float(sampler2DShadow,vec4,vec2,vec2,ivec2)')
  ]
].flat().join`\n`

const vertexSource = () => `in highp int gl_VertexID, gl_InstanceID;
out highp vec4 gl_Position;
out highp float gl_PointSize;`

const fragmentSource = () => `in highp vec4 gl_FragCoord;
in bool gl_FrontFacing;
in mediump vec2 gl_PointCoord;
out highp float gl_FragDepth;
` + (STRICT ? biased(',float') + protos('dFdx dFdy fwidth', 'genType(genType)') : '')

// es300 is shared by all shader stages, the others extend it.
const builtins = /*#__PURE__*/ (() => {
  const sets = {}
  if (BUILTINS.es300 || BUILTINS.es300Vertex || BUILTINS.es300Fragment) {
    const es300 = define(es300Source())
    if (BUILTINS.es300) sets.es300 = es300
    if (BUILTINS.es300Vertex) sets.es300Vertex = define(vertexSource(), es300)
    if (BUILTINS.es300Fragment) sets.es300Fragment = define(fragmentSource(), es300)
  }
  return sets
})()
return { define, parse, builtins }
})()
const { toWGSL } = (() => { 'use strict'
// glerse-wgsl: the IR of glerse.js -> WGSL. Needs only the IR, so it works with any build of the parser.
//
//   import { parse, builtins } from './glerse.js'
//   import { toWGSL, linkWGSL } from './glerse-wgsl.js'
//
//   const { vertex, fragment, buffers, textures, attributes, targets, warnings } =
//     linkWGSL(parse(vs, builtins.es300Vertex), parse(fs, builtins.es300Fragment))
//   const { code } = toWGSL(parse(fs, builtins.es300Fragment), { stage: 'fragment' })
//
// linkWGSL matches varyings by name and shares uniforms between the stages. toWGSL translates one module. Without
// `stage` it makes no entry point: all functions are translated, and `in`/`out` globals become private variables.
// `initFunction`, if not null, then names a function to call before any other, and `names` gives the WGSL name of each
// function by its GLSL signature, as in { 'mainImage(vec4, vec2)': 'a' }.
//
// Names in the WGSL are short and made up, except for the entry point, what `prelude` declares, and structs from define()
// with their members, which keep the names they have in GLSL and so must be valid in WGSL.
//
// Options:
//   stage         'vertex' or 'fragment' (toWGSL only)
//   entryPoint    name of the entry point, 'main' by default
//   group         bind group of all resources, 0 by default
//   flipY         false: the image is upright on a canvas. True: framebuffers have the memory layout of OpenGL (first row
//                 at the bottom), for textures that are rendered to and then sampled. It reverses the winding order, so
//                 use frontFace: 'cw' where OpenGL has CCW
//   convertDepth  true by default: maps clip space depth from -w..w to 0..w
//   varyings      { name: location } for toWGSL, such as the `varyings` of the other stage's result
//   prelude       WGSL to put before the code. It can use structs from define(), but no other names from GLSL
//   functions     WGSL for functions from define() that have no body, by name or by signature, as in 'f(vec2, float)':
//                 the name of a function, or (...args) => expression. Otherwise `prelude` has to define them by name.
//                 `out` and `inout` parameters are ptr<function, T>, samplers are a texture and a sampler
//   variables     WGSL expressions for variables from define(), by name
//
// Resources. The result lists what the code uses:
//   buffers   { name, type, group, binding, size, members: [{ name, type, offset, size, stride?, columnStride?, rowMajor?,
//             members? }] }. All have the std140 layout. `stride` is that of arrays, where `members` are those of an element.
//             Matrices have `columnStride` between columns, or between rows if `rowMajor`.
//             There is one for each uniform block, named after the block, and one for each element of an array of blocks,
//             named like 'B[0]'. All other uniforms, structs included, are members of the buffer 'uniforms'
//   textures  { name, type, group, binding, samplerBinding, sampleType, viewDimension }. `samplerBinding` is null if the code
//             needs no sampler. Samplers in arrays and structs are separate textures, named like 'a[0]' and 's.a'
//
// Differences from OpenGL that need something from the caller:
//   - gl_FragCoord counts from the bottom, so unless flipY is set, using it adds a float uniform 'gl_ViewportHeight' to the
//     buffer 'uniforms', to be set to the height of the render target in pixels.
//   - WebGPU cannot sample integer textures. They are read at the nearest texel with clamp-to-edge wrapping, at level 0
//     unless the shader gives one. Integer cube maps are bound as '2d-array'.
//   - Flat varyings come from the first vertex of a triangle rather than the last.
//   - Points are always one pixel: gl_PointSize is ignored and gl_PointCoord is the center.
//   - Comparison samplers read level 0 in vertex shaders and whenever there is a level or gradient.
// Those about integer textures, points and comparison samplers are reported in `warnings` when a shader depends on them.

// ---- Build switch: a plain constant, so that the minifier removes the checks it disables ----

// true: incorrect input throws an Error saying what is wrong. false: no checks, for a smaller file. Incorrect input, such
// as a shader that does not link or a prelude without a function it needs, is then undefined behaviour: the WGSL may be
// invalid, or anything may be thrown, but translation still ends. Correct input gives the same WGSL either way.
// Checks are written as `STRICT && ...` directly, never through a variable.
const STRICT = true

const words = s => s.split(/\s+/)
const { floor } = Math
const range = n => {
  const a = []
  for (let i = 0; i < n; i++) a.push(i)
  return a
}
const memo = (map, key, make) => {
  if (!map.has(key)) map.set(key, make(key))
  return map.get(key)
}

// ---- Names ----

// The functions of GLSL itself, by the base types of their parameters. Anything else called `sin` is from define().
const SIGNATURES = { __proto__: null }
Object.entries({
  f: 'radians degrees sin cos tan asin acos sinh cosh tanh asinh acosh atanh exp log exp2 log2 sqrt inversesqrt floor trunc round roundEven ceil fract normalize isnan isinf floatBitsToInt floatBitsToUint packSnorm2x16 packUnorm2x16 packHalf2x16 length transpose determinant inverse dFdx dFdy fwidth',
  'f i': 'abs sign', i: 'intBitsToFloat', u: 'uintBitsToFloat unpackSnorm2x16 unpackUnorm2x16 unpackHalf2x16', b: 'any all not', 'f f,f': 'atan',
  'f,f': 'pow mod modf step distance dot cross reflect matrixCompMult outerProduct',
  'f,f i,i u,u': 'min max lessThan lessThanEqual greaterThan greaterThanEqual', 'f,f i,i u,u b,b': 'equal notEqual',
  'f,f,f': 'smoothstep faceforward refract', 'f,f,f i,i,i u,u,u': 'clamp', 'f,f,f f,f,b': 'mix'
}).map(([signatures, names]) => words(names).map(name => SIGNATURES[name] = words(signatures)))
const TEXTURE = /^(?:texture(Size)?(Proj)?(Lod|Grad)?(Offset)?|texelFetch(Offset)?)$/
const isLanguage = ({ builtin, body, params, name }) => builtin && !body && (params[0]?.type.dim ? TEXTURE.test(name)
  : SIGNATURES[name]?.includes(params.map(p => p.type.cols && p.type.base[0]).join()))
const signature = fn => `${fn.name}(${fn.params.map(p => p.type.name).join(', ')})`

// WGSL names are made up: a to z and A to Z, then names that start with a capital letter that no word of WGSL starts with,
// so that no name can be a keyword, a reserved word or a built-in.
const LETTERS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ', FIRST = LETTERS.slice(26).replace(/[NS]/g, ''), REST = LETTERS + '0123456789_'
const shortName = n => {
  if (n < 52) return LETTERS[n]
  let name = FIRST[(n -= 52) % 24]
  for (n = floor(n / 24); n >= 0; n = floor(n / 63) - 1) name += REST[n % 63]
  return name
}

// ---- Types ----
// Only numbers have `cols`, samplers `dim`, arrays `of` and structs `fields`.

const num = (base, rows, cols = 1) => ({ base, rows, cols })
const FLOAT = { ...num('float', 1), name: 'float' }, BOOL = num('bool', 1)
const SCALARS = { float: 'f32', int: 'i32', uint: 'u32', bool: 'bool' }

// The sum of f() over all numbers in a type.
const total = (t, f) => t.of ? t.size * total(t.of, f) : t.fields ? t.fields.reduce((n, g) => n + total(g.type, f), 0) : f(t)
const components = t => total(t, t => t.cols * t.rows)
const locations = t => total(t, t => t.cols)   // that a varying, attribute or output takes

// The samplers in a type, and whether there is anything else in it.
const samplersIn = (type, path = '') => type.dim ? [{ path, type }]
  : type.of && !type.of.cols ? range(type.size).flatMap(i => samplersIn(type.of, `${path}[${i}]`))
  : type.fields ? type.fields.flatMap(f => samplersIn(f.type, `${path}.${f.name}`)) : []
const hasData = t => t.of ? hasData(t.of) : t.fields ? t.fields.some(f => hasData(f.type)) : !t.dim

const rowMajor = (quals, inherited) => !!quals.row_major || !quals.column_major && inherited

const roundUp = (n, to) => Math.ceil(n / to) * to
const std140 = (t, rm) => {
  if (t.of) {
    const e = std140(t.of, rm), stride = roundUp(e.size, 16)
    return { ...e, align: 16, size: stride * t.size, stride }
  }
  if (t.fields) {
    let end = 0
    const members = t.fields.filter(f => hasData(f.type)).map(f => {
      const { align, size, ...rest } = std140(f.type, rowMajor(f.quals, rm)), offset = roundUp(end, align)
      end = offset + size
      return { name: f.name, type: f.type.name, offset, size, ...rest }
    })
    return { align: 16, size: roundUp(end, 16), members }
  }
  return t.cols > 1 ? { align: 16, size: 16 * (rm ? t.rows : t.cols), columnStride: 16, rowMajor: rm }
    : { align: t.rows > 2 ? 16 : 4 * t.rows, size: 4 * t.rows }
}

// Whether a uniform is a block, or an array of them.
const isBlock = v => {
  const t = v.type.of || v.type
  if (STRICT && t.fields && t.block == null) throw Error('The IR is from an older version of glerse, without `block` in struct types')
  return t.block
}
// Identifies a uniform in both stages: blocks match by the name of the block, others by that of the variable.
const resourceKey = v => (v.builtin ? 'define ' : '') + (isBlock(v) ? `block ${(v.type.of || v.type).name}` : v.name)

const textureShape = ({ base, dim }) => dim[1] == 'D' ? dim.toLowerCase().replace(/a/, '-a') : base == 'float' ? 'cube' : '2d-array'
const textureType = t => {
  const shape = textureShape(t).replace('-', '_')
  return t.shadow ? 'texture_depth_' + shape : `texture_${shape}<${SCALARS[t.base]}>`
}
const samplerType = t => t.shadow ? 'sampler_comparison' : 'sampler'

// ---- Walking the IR ----

const isNode = x => x && typeof x == 'object'
// Nodes of one kind have the same keys, so the children of each kind are looked up once. Cases have no kind.
const KIDS = {}
const children = n => {
  const result = []
  for (const key of n.kind ? KIDS[n.kind] ||= CHILDREN.filter(k => k in n) : CHILDREN) {
    const c = n[key]
    if (Array.isArray(c)) { for (const x of c) if (isNode(x)) result.push(x) }
    else if (isNode(c)) result.push(c)
  }
  return result
}
const CHILDREN = words('target object left arg value right test then else index init args cases body update')
const some = (n, f) => f(n) || children(n).some(c => some(c, f))

const isOut = p => p.quals.out || p.quals.inout

// Whether execution can continue after a list of statements. May be true when it cannot.
const isJump = n => /^(return|discard|break|continue)$/.test(n.kind)
const completes = list => {
  const last = list.at(-1)
  return !last || !isJump(last) && (last.kind != 'block' || completes(last.body))
    && (last.kind != 'if' || completes(last.then) || completes(last.else))
}

// ---- Expressions as text ----
// A value is { s, p, op, lt, k, st, fx, call, raw }:
//   s     WGSL text
//   p     precedence of its outermost operator: 9 is a primary expression, 8 unary, 7 to 2 as in PRECEDENCE
//   lt    ends in a comparison with <, which a > further on could turn into a template, as in f(a < b, c > (d))
//   k     value if it is a constant expression in WGSL: a flat array of numbers, as in the IR
//   st    stable: gives the same result when evaluated later
//   fx    calls a function that may have side effects
//   call  is just a function call, so it can be a statement
//   raw   [left operand, operator, right operand]: for making compound assignments

const PRECEDENCE = {}
;['&& ||', '& | ^', '== != < > <= >=', '<< >>', '+ -', '* / %'].map((ops, i) => words(ops).map(op => PRECEDENCE[op] = i + 2))

const atom = (s, k) => ({ s, p: 9, st: true, k })
const primary = v => v.p > 8 ? v.s : `(${v.s})`
const join = vs => vs.map(v => vs.length > 1 && v.lt ? `(${v.s})` : v.s).join(', ')
const merge = (vs, s, more) => {
  let fx = false, st = true
  for (const v of vs) {
    if (v.fx) fx = true
    if (!v.st) st = false
  }
  return { s, p: 9, fx, st, ...more }
}
const callOf = (name, ...vs) => merge(vs, `${name}(${join(vs)})`)
const prefix = (op, v) => merge([v], op + (v.p < 8 || op + v.s[0] == '--' ? `(${v.s})` : v.s), { p: 8 })
const infix = (l, op, r) => {
  const p = PRECEDENCE[op]
  // WGSL has no precedence between many of the operators. The digits are what an operand has to exceed, by `p`.
  const left = l.p > '  375756'[p] || p < 4 && l.op == op ? l.s : `(${l.s})`, bare = r.p > '  375767'[p]
  return merge([l, r], `${left} ${op} ${bare ? r.s : `(${r.s})`}`, { p, op, lt: op == '<' || p < 3 && bare && r.lt, raw: [l.s, op, r.s] })
}
const swizzle = (v, indices) => merge([v], `${primary(v)}.${indices.map(i => 'xyzw'[i]).join('')}`)
// The first of `rows` components.
const trim = (v, rows, n) => n < rows ? swizzle(v, range(n)) : v
const element = (v, i) => merge([v], `${primary(v)}[${i}]`)

// WGSL evaluates constant expressions when it compiles, and rejects those that overflow or have no finite result, where
// GLSL gives infinity, NaN or wraps around. The parser has already replaced every constant expression with its value, so
// constants only appear here as operands. `k` is the value of those, and where an operation that this file adds could
// fail with constant operands, they are put in `let` declarations, which are not constant expressions.
const { fround } = Math
const finite = k => k?.every(Number.isFinite)
const convert = (x, base) => base == 'float' ? fround(x) : base == 'bool' ? +!!x : base == 'uint' ? x >>> 0 : x | 0

const scalarText = (base, x) => {
  if (base == 'bool') return `${!!x}`
  if (base != 'float') return base == 'uint' ? x + 'u' : `${x}`
  if (Object.is(x, -0)) return '-0.0'
  let digits = 1, s
  if (Number.isInteger(x) && x < 1e6 && x > -1e6) return x + '.0'
  while (fround(s = +x.toPrecision(digits)) != x) digits++
  return /[.e]/.test(s) ? `${s}` : s + '.0'
}

// Inverse matrices. That of 4x4 is from Lengyel, "Foundations of Game Engine Development", volume 1.
const INVERSE = [, , ['return mat2x2f(_a[1][1], -_a[0][1], -_a[1][0], _a[0][0]) * (1.0 / determinant(_a));'],
  ['let _b = cross(_a[1], _a[2]);', 'return transpose(mat3x3f(_b, cross(_a[2], _a[0]), cross(_a[0], _a[1]))) * (1.0 / dot(_a[0], _b));'],
  ['let _b = _a[0].xyz;', 'let _c = _a[1].xyz;', 'let _d = _a[2].xyz;', 'let _e = _a[3].xyz;',
    'let _s = cross(_b, _c);', 'let _t = cross(_d, _e);', 'let _u = _b * _a[1].w - _c * _a[0].w;', 'let _v = _d * _a[3].w - _e * _a[2].w;',
    'return transpose(mat4x4f(vec4f(cross(_c, _v) + _t * _a[1].w, -dot(_c, _t)), vec4f(cross(_v, _b) - _t * _a[0].w, dot(_b, _t)), '
      + 'vec4f(cross(_e, _u) + _s * _a[3].w, -dot(_e, _s)), vec4f(cross(_u, _d) - _s * _a[2].w, dot(_d, _s)))) * (1.0 / (dot(_s, _v) + dot(_t, _u)));']]

const COMPARISONS = { lessThan: '<', lessThanEqual: '<=', greaterThan: '>', greaterThanEqual: '>=', equal: '==', notEqual: '!=' }
const RENAMED = { inversesqrt: 'inverseSqrt', roundEven: 'round', dFdx: 'dpdx', faceforward: 'faceForward' }

// Puts the lines of WGSL code together. Blocks are indented here, so nothing before this has to.
const print = lines => {
  let depth = 0, text = ''
  for (const line of lines) {
    if (line[0] == '}') depth--
    text += '  '.repeat(depth) + line + '\n'
    if (line.at(-1) == '{') depth++
  }
  return text
}
const section = lines => lines.length ? [...lines, ''] : []

// Gives `vars` the locations they ask for, and the first free ones to the others: name -> location
const assignLocations = vars => {
  const taken = new Set, result = {}
  for (const given of [true, false]) for (const { name, type, quals: { location } } of vars) if (given == (location != null)) {
    const slots = range(locations(type))
    let at = location || 0
    while (!given && slots.some(i => taken.has(at + i))) at++
    for (const i of slots) taken.add(at + i)
    result[name] = at
  }
  return result
}

// ---- Translation ----

// `sources`: [IR, stage] of each module
const compile = (sources, { entryPoint = 'main', group = 0, flipY, convertDepth = true, varyings: given, prelude = '', functions = {}, variables = {} }) => {
  const inPrelude = name => RegExp(`\\b${name}\\b`).test(prelude)

  // ---- Resources and locations, shared by the stages ----
  const warnings = new Set, varyings = new Map
  // Uniforms outside of blocks are members of one buffer, which has the key ''.
  const uniforms = new Map, textures = new Map, defaults = { name: 'uniforms', type: { name: 'Uniforms' }, rm: false }, blocks = new Map([['', defaults]])
  const layout = ({ type, quals, rm }) => type.name + JSON.stringify(std140(type, quals ? rowMajor(quals, false) : rm))
  const put = (map, key, entry) => {
    const first = memo(map, key, () => entry)
    if (STRICT && layout(first) != layout(entry)) throw Error(`Uniform '${entry.name}' has different types in the two stages`)
  }
  let attributes, targets, height

  // Finds what a module uses, starting from main() if there is a stage. Returns what is needed of it before write(), which
  // translates the module once all modules are known. That in turn returns a function that gives the final code.
  const load = ([ir, stage]) => {
    const used = new Set, assigned = new Set, locals = new Set, reachable = new Set, impure = new Set, shared = new Map
    let invariant = ''
    // Built-in variables can have several objects (see "Sets are shared" in README.md), so one of them stands for all.
    const canon = v => {
      if (!v.builtin || locals.has(v)) return v
      if (v.quals.invariant && v.name == 'gl_Position') invariant = '@invariant '
      return memo(shared, v.name || v.type.name, () => v)
    }
    // The variable that an expression is a part of, if any.
    const root = e => {
      while (e.object) e = e.object
      return e.kind == 'ref' && canon(e.ref)
    }
    const visit = fn => {
      if (reachable.has(fn) || isLanguage(fn)) return
      if (STRICT && !fn.body && !fn.builtin) throw Error(`Function '${signature(fn)}' has no definition`)
      reachable.add(fn)
      if (!fn.body) return
      for (const p of fn.params) locals.add(p)
      fn.body.forEach(walk)
    }
    // Returns whether a node has side effects, and adds those to `impure`.
    const walk = n => {
      let fx = n.kind == 'assign'
      if (fx) assigned.add(root(n.target))
      if (n.kind == 'var') locals.add(n)
      if (n.kind == 'call') {
        visit(n.fn)
        fx = !isLanguage(n.fn)
        n.fn.params.forEach((p, i) => {
          if (isOut(p)) fx = assigned.add(root(n.args[i]))
        })
      }
      if (n.kind == 'ref') {
        const v = canon(n.ref)
        if (!locals.has(v) && !used.has(v)) {
          used.add(v)
          if (v.init && !v.value) walk(v.init)
        }
      }
      for (const c of children(n)) if (walk(c)) fx = true
      if (fx) impure.add(n)
      return fx
    }
    const main = ir.functions.find(f => f.name == 'main' && !f.params.length)
    if (STRICT && stage && !main) throw Error(`The ${stage} shader has no main()`)
    stage ? visit(main) : ir.functions.forEach(visit)

    const own = v => v.builtin && (/^gl_/.test(v.name) || v.name in variables)
    const globals = [...[...used].filter(v => v.builtin), ...ir.globals]
    const io = kind => stage ? globals.filter(v => v.quals[kind] && !own(v)) : []
    const gl = name => !(name in variables) && [...used].find(v => v.builtin && v.name == name)
    if (stage == 'fragment' && !flipY && gl('gl_FragCoord')) height = { name: 'gl_ViewportHeight', type: FLOAT, quals: {} }

    const types = new Map, buffered = new Set   // each stage has its own objects for the same struct
    for (const v of globals) if (v.quals.uniform && used.has(v) && !own(v)) {
      const key = resourceKey(v), { name, quals } = v, type = v.type.of || v.type
      buffered.add(v)
      // Each element of an array of blocks is a buffer of its own.
      if (isBlock(v)) for (const i of v.type.of ? range(v.type.size).map(i => `[${i}]`) : ['']) {
        types.set(key + i, type)
        put(blocks, key + i, { name: type.name + i, type, rm: rowMajor(quals, false) })
      }
      else {
        types.set(key, v.type)
        for (const { path, type } of samplersIn(v.type)) put(textures, key + path, { name: name + path, type, sampler: {} })
        if (hasData(v.type)) put(uniforms, key, { name, type: v.type, quals, index: uniforms.size })
      }
    }

    const write = () => {
      // ---- Names ----
      // Every name is used once in the module, so that no scope can hide another. Those of the caller are kept: the
      // entry point, what the prelude declares, and structs from define(), which the prelude may use.
      const kept = new Set([entryPoint])
      for (const [, name] of prelude.matchAll(/\b(?:fn|struct|alias|const|override|var(?:\s*<[^>]*>)?)\s+(\w+)/g)) kept.add(name)
      const keep = t => {
        for (; t; t = t.of) if (t.fields && t.builtin && !kept.has(t.name)) {
          kept.add(t.name)
          t.fields.map(f => keep(f.type))
        }
      }
      for (const v of [...used, ...locals]) keep(v.type)
      for (const fn of reachable) keep(fn.type)
      let count = 0
      const fresh = () => {
        let name
        while (kept.has(name = shortName(count++)));
        return name
      }

      // ---- Statements written so far ----
      let out = []
      const push = (...lines) => { out.push(...lines) }
      // Returns the result of f() and the statements it wrote.
      const capture = f => {
        const saved = out, lines = out = [], result = f()
        out = saved
        return [result, lines]
      }

      // ---- Types and helper functions ----
      const declarations = [], helpers = [], helperNames = new Map
      const struct = (name, fields) => declarations.push(`struct ${name} {`, ...fields, '}', '')
      // A function that is written when first used. Its parameters are _a, _b and so on. Returns the name.
      const helper = (key, params, type, body) => memo(helperNames, key, () => {
        const name = fresh()
        helpers.push(`fn ${name}(${params.map((t, i) => `_${'abcde'[i]}: ${t}`).join(', ')}) -> ${type} {`, ...body(), '}', '')
        return name
      })

      // Members of structs from define() keep their names, as the prelude may use them.
      const fieldName = (t, i) => t.builtin ? t.fields[i].name : shortName(i)
      // Calls f(type, name, quals) for the members of a struct that are not samplers.
      const members = (t, f) => t.fields.flatMap(({ type, quals }, i) => hasData(type) ? f(type, fieldName(t, i), quals) : [])

      const structNames = new Map
      const typeText = t => t.of ? `array<${typeText(t.of)}, ${t.size}>`
        : t.cols > 1 ? `mat${t.cols}x${t.rows}f`
        : t.cols ? t.rows < 2 ? SCALARS[t.base] : `vec${t.rows}${t.base == 'bool' ? '<bool>' : t.base[0]}`
        : memo(structNames, t, () => {
          const name = t.builtin ? t.name : fresh()
          struct(name, members(t, (type, name) => `${name}: ${typeText(type)},`))
          return name
        })

      // Types in uniform buffers, where std140 differs from the layout of WGSL types. `rm`: matrices are row-major.
      const hostNames = [new Map, new Map]
      const hostText = (t, rm, inArray) => {
        if (t.of) return `array<${hostText(t.of, rm, true)}, ${t.size}>`
        if (t.fields) return memo(hostNames[+rm], t, () => {
          const name = fresh()
          // The alignment of the first member makes that of the struct and its size multiples of 16.
          let align = '@align(16) '
          struct(name, members(t, (type, name, quals) => {
            const line = `${align}${name}: ${hostText(type, rowMajor(quals, rm))},`
            align = ''
            return line
          }))
          return name
        })
        if (t.cols > 1) {
          const [cols, rows] = rm ? [t.rows, t.cols] : [t.cols, t.rows]
          return rows < 3 ? `array<vec4f, ${cols}>` : `mat${cols}x${rows}f`
        }
        return typeText(num(t.base == 'bool' ? 'uint' : t.base, inArray && t.rows < 3 ? 4 : t.rows))
      }
      const isNative = (t, rm, inArray) => t.of ? isNative(t.of, rm, true)
        : t.cols > 1 ? !rm && t.rows > 2 : t.cols && t.base != 'bool' && (!inArray || t.rows > 2)
      // Converts the text `s` of a value in a uniform buffer.
      const fromHost = (s, t, rm, inArray) => {
        if (isNative(t, rm, inArray)) return atom(s)
        if (t.cols == 1) {
          const v = atom(inArray && t.rows < 3 ? s + ['.x', '.xy'][t.rows - 1] : s)
          return t.base == 'bool' ? infix(v, '!=', empty(num('uint', t.rows))) : v
        }
        const to = typeText(t)
        return atom(`${helper(`load ${to} ${rm}`, [hostText(t, rm)], to, () =>
          t.of ? [`var _r: ${to};`, `for (var _i = 0; _i < ${t.size}; _i++) {`, `_r[_i] = ${fromHost('_a[_i]', t.of, rm, true).s};`, '}', 'return _r;']
            : [`return ${t.fields ? `${to}(${join(members(t, (type, name, quals) => fromHost('_a.' + name, type, rowMajor(quals, rm))))})`
              : rm ? `transpose(${fromHost('_a', num('float', t.cols, t.rows), false).s})`
              : `${to}(${range(t.cols).map(i => `_a[${i}].xy`).join(', ')})`};`])}(${s})`)
      }

      // ---- Values ----
      const literal = (t, k) => {
        // Constants of another type, as when converting to this one.
        if (t.cols) k = k.map(x => convert(x, t.base))
        let at = 0
        const one = (base, x) => Number.isFinite(x) ? scalarText(base, x)
          : `${helper('float', ['u32'], 'f32', () => ['return bitcast<f32>(_a);'])}(${new Uint32Array(new Float32Array([x]).buffer)[0]}u)`
        const text = t => {
          if (t.rows * t.cols == 1) return one(t.base, k[at++])
          let parts
          if (t.cols) {
            parts = k.slice(at, at += t.cols * t.rows)
            if (t.cols < 2 && parts.every(x => Object.is(x, parts[0]))) parts.length = 1
            parts = parts.map(x => one(t.base, x))
          }
          else parts = t.of ? range(t.size).map(() => text(t.of)) : t.fields.map(f => text(f.type))
          return `${typeText(t)}(${parts.join(', ')})`
        }
        const s = text(t)
        return { s, p: s[0] == '-' ? 8 : 9, st: true, k: finite(k) ? k : undefined }
      }
      const zero = t => literal(t, range(t.rows).map(() => 0))
      const empty = t => atom(t.rows < 2 ? scalarText(t.base, 0) : typeText(t) + '()')

      const temp = v => {
        const name = fresh()
        push(`let ${name} = ${v.s};`)
        return atom(name)
      }
      // For values that are written more than once.
      const once = v => v.st && /^-?[\w.]+$/.test(v.s) ? v : temp(v)
      // For operands of what WGSL might not be able to evaluate as a constant expression.
      const runtime = vs => vs.every(v => v.k) ? vs.map(temp) : vs

      // Evaluates operands in order. If a later one needs statements, those before it are kept in variables.
      const sequence = fs => {
        const parts = fs.map(capture), last = parts.findLastIndex(([, lines]) => lines.length)
        return parts.map(([v, lines], i) => {
          push(...lines)
          return i < last && !v.lv && !v.st ? temp(v) : v
        })
      }
      const exprs = es => sequence(es.map(e => () => expr(e)))

      const splat = (v, from, to) => from.rows == to.rows ? v : v.k ? literal(to, range(to.rows).map(() => v.k[0])) : callOf(typeText(to), v)
      const convertTo = (base, from, v) => {
        const to = num(base, from.rows)
        return from.base == base ? v : v.k ? literal(to, v.k) : base == 'bool' ? infix(v, '!=', zero(from)) : callOf(typeText(to), v)
      }

      // Whether evaluating `e` can change the variable `v`.
      const writes = (e, v) => assigned.has(v) && some(e, n => n.kind == 'assign' ? root(n.target) == v
        : n.kind == 'call' && (!locals.has(v) && !isLanguage(n.fn) || n.fn.params.some((p, i) => isOut(p) && root(n.args[i]) == v)))

      // ---- Operators ----
      const equal = (op, type, ...vs) => {
        const [l, r] = vs, not = op == '!='
        if (type.cols == 1) return type.rows < 2 ? infix(l, op, r) : callOf(not ? 'any' : 'all', infix(l, op, r))
        const text = typeText(type), part = (type, path) => equal('==', type, atom('_a' + path), atom('_b' + path))
        const v = callOf(helper('equal_' + text, [text, text], 'bool', () => type.of
          ? [`for (var _i = 0; _i < ${type.size}; _i++) {`, `if (${prefix('!', part(type.of, '[_i]')).s}) {`, 'return false;', '}', '}', 'return true;']
          : [`return ${(type.fields ? members(type, (t, name) => part(t, '.' + name))
            : range(type.cols).map(i => part(num('float', type.rows), `[${i}]`))).reduce((a, b) => infix(a, '&&', b)).s};`]), l, r)
        return not ? prefix('!', v) : v
      }

      const matrixOperator = (op, type, lt, l, rt, r) => {
        const part = (t, name, i) => t.cols > 1 ? `${name}[${i}]` : name, text = typeText(type)
        return callOf(helper(`${{ '+': 'add', '-': 'subtract', '*': 'multiply', '/': 'divide' }[op]}_${typeText(lt)}_${typeText(rt)}`, [lt, rt].map(typeText), text, () =>
          [`return ${text}(${range(type.cols).map(i => `${part(lt, '_a', i)} ${op} ${part(rt, '_b', i)}`).join(', ')});`]), l, r)
      }

      const binary = (op, type, lt, l, rt, r) => {
        if (op == '==' || op == '!=') return equal(op, lt, l, r)
        const both = lt.cols > 1 && rt.cols > 1, int = /int/.test(lt.base)
        if (lt.cols > 1 || rt.cols > 1) return op == '*' || both && op != '/' ? infix(l, op, r) : matrixOperator(op, type, lt, l, rt, r)
        const p = PRECEDENCE[op]
        // Constant shifts by too much and divisions by zero are errors in WGSL, even if the left operand is not constant.
        if (p == 5 ? r.k?.some(x => x < 0 || x > 31) : int && p == 7 && op != '*' && r.k?.includes(0)) r = temp(r)
        if (p == 5) r = splat(convertTo('uint', rt, r), rt, num('uint', lt.rows))
        if (p == 3) {
          l = splat(l, lt, type)
          r = splat(r, rt, type)
        }
        return infix(l, op == '^^' ? '!=' : op, r)
      }

      const unary = ({ op, arg, type }) => {
        const v = expr(arg)
        return op == '+' ? v : op != '-' ? prefix(op, v)
          : type.cols > 1 ? infix(literal(FLOAT, [-1]), '*', v) : type.base == 'uint' ? infix(empty(type), '-', v) : prefix('-', v)
      }

      // Runs one of two branches, which are from capture(), and keeps its result.
      const branch = (type, test, a, b) => {
        const name = fresh()
        push(`var ${name}: ${typeText(type)};`, `if (${test.s}) {`, ...a[1], `${name} = ${a[0].s};`, '} else {', ...b[1], `${name} = ${b[0].s};`, '}')
        return atom(name)
      }
      const logic = e => {
        const l = expr(e.left), and = e.op == '&&', r = capture(() => expr(e.right)), skip = [atom(`${!and}`), []]
        return !r[1].length ? infix(l, e.op, r[0]) : and ? branch(BOOL, l, r, skip) : branch(BOOL, l, skip, r)
      }
      const conditional = e => {
        const test = expr(e.test), a = capture(() => expr(e.then)), b = capture(() => expr(e.else))
        // select() evaluates both, which must not be noticeable, and should not be slow.
        return a[1].length || b[1].length || a[0].fx || b[0].fx || e.type.cols != 1 ? branch(e.type, test, a, b)
          : callOf('select', b[0], a[0], test.fx ? temp(test) : test)
      }

      // ---- Variables ----
      const places = new Map   // var -> value for reading it; `pointer` is the name of a ptr parameter
      const globalLines = []
      const read = v => memo(places, v, () => {
        const { name, type, quals, value, builtin } = v, text = typeText(type)
        if (builtin && name in variables) return { ...atom(/^[\w.]+$/.test(variables[name]) ? variables[name] : `(${variables[name]})`), st: false }
        const range = builtin && name == 'gl_DepthRange', k = range ? [0, 1, 1] : quals.const && value
        if (k && !finite(k)) return literal(type, k)
        if (quals.const && !v.init) {
          if (STRICT && !inPrelude(name)) throw Error(`Constant '${name}' has no value: define it in options.variables or options.prelude`)
          return atom(name)
        }
        const here = fresh()
        globalLines.push(`${k ? 'const' : 'var<private>'} ${here}${range ? '' : ': ' + text}${finite(k || value) ? ` = ${literal(type, k || value).s}` : ''};`)
        return { ...atom(here, k || undefined), st: k || !assigned.has(v) }
      })

      // Expressions within uniform buffers are followed down to what is needed, and converted at the end.
      const isRowMajor = e => e.kind == 'ref' ? rowMajor(canon(e.ref).quals, false)
        : e.kind == 'field' ? rowMajor(e.object.type.fields[e.index].quals, isRowMajor(e.object)) : isRowMajor(e.object)
      const isHost = e => e.kind == 'ref' ? buffered.has(canon(e.ref))
        : e.kind == 'field' ? isHost(e.object)
        : e.kind == 'index' && isHost(e.object) && (e.object.type.of || e.object.type.cols > 1 && !isRowMajor(e.object))
      const bufferNames = new Map
      const buffer = key => {
        current.resources.add(blocks.get(key))
        return memo(bufferNames, key, fresh)
      }
      const uniform = i => `${buffer('')}.${fieldName(defaultType, i)}`
      const host = e => {
        const { kind, object } = e, inArray = kind == 'index' && object.kind == 'ref' && isBlock(canon(object.ref))   // an array of blocks
        if (kind == 'ref' || inArray) {
          const v = canon((inArray ? object : e).ref), i = inArray && constantIndex(e), key = resourceKey(v)
          return isBlock(v) ? buffer(key + (inArray ? `[${i}]` : '')) : uniform(uniforms.get(key).index)
        }
        return kind == 'field' ? `${host(object)}.${fieldName(object.type, e.index)}`
          : `${pin(impure.has(e.index), () => host(object))}[${indexOf(e.index).s}]`
      }
      const constantIndex = e => {
        const { k } = expr(e.index)
        if (STRICT && !k) throw Error('Arrays of samplers and uniform blocks need constant indices')
        return k[0]
      }

      // While `pinned`, indices are kept in variables, because something evaluated later could change them.
      let pinned = false
      const pin = (on, f) => {
        const saved = pinned
        pinned ||= on
        const result = f()
        pinned = saved
        return result
      }
      const indexOf = e => {
        const v = expr(e)
        return pinned && !v.st ? temp(v) : v
      }

      // Where to assign: { lv: true, s, v }, with `sw` for several components: those of `s` in order.
      const lvalue = e => {
        const { kind, object } = e, to = (s, sw) => ({ lv: true, s, sw })
        if (kind == 'ref') {
          const v = canon(e.ref)
          return { ...to(read(v).s), v }
        }
        if (STRICT && !object) throw Error('Cannot assign to this expression')
        const { s, sw } = pin(kind == 'index' && impure.has(e.index), () => lvalue(object))
        if (kind == 'field') return to(`${s}.${fieldName(object.type, e.index)}`)
        if (kind == 'index') {
          const { s: i, k } = indexOf(e.index)
          return to(!sw ? `${s}[${i}]` : k ? `${s}.${'xyzw'[sw[k[0]]]}` : `${s}[vec${sw.length}i(${sw.join(', ')})[${i}]]`)
        }
        const indices = e.indices.map(i => sw ? sw[i] : i)
        return indices[1] == null ? to(swizzle(atom(s), indices).s) : to(s, indices)
      }
      const fetch = ({ s, sw }) => ({ s: sw ? swizzle(atom(s), sw).s : s, p: 9 })
      const store = ({ s, sw }, v) => {
        const { raw } = v
        if (sw) {
          v = once(v)
          sw.map((c, i) => push(`${s}.${'xyzw'[c]} = ${v.s}.${'xyzw'[i]};`))
        }
        else push(raw?.[0] != s || /[24]/.test(PRECEDENCE[raw[1]]) ? `${s} = ${v.s};` : v.counter && /^1u?$/.test(raw[2]) && /[+-]/.test(raw[1]) ? s + raw[1] + raw[1] + ';' : `${s} ${raw[1]}= ${raw[2]};`)
      }
      const assign = ({ target, op, value, post }, wanted) => {
        const t = target.type
        // Whether the target is written more than once, or read again.
        const twice = wanted || target.indices?.[1] != null || impure.has(target) || impure.has(value)
        const [lv, v] = sequence([() => pin(twice, () => lvalue(target)), () => expr(value)])
        const old = post && wanted && temp(fetch(lv))
        store(lv, op ? { ...binary(op, t, t, fetch(lv), value.type, v), counter: t.cols * t.rows == 1 && t.base != 'float' } : v)
        return wanted && (old || fetch(lv))
      }

      // ---- Constructors ----
      const construct = e => {
        const t = e.type, from = e.args.map(a => a.type), args = exprs(e.args), [a] = args, [at] = from, { base, rows, cols } = t
        const make = vs => callOf(typeText(t), ...vs)
        if (!cols) return make(args)
        if (cols * rows == 1) return convertTo(base, num(at.base, 1), trim(at.cols > 1 ? element(a, 0) : a, at.rows, 1))
        if (!args[1]) {
          if (at.cols == cols && at.rows == rows) return convertTo(base, at, a)
          const scalar = at.cols * at.rows == 1
          if (scalar && cols < 2) return splat(convertTo(base, at, a), at, t)
          if (cols > 1 && (scalar || at.cols > 1)) {
            const v = once(scalar ? convertTo(base, at, a) : a), unit = (c, r) => literal(FLOAT, [+(c == r)])
            return make(scalar ? range(cols * rows).map(i => i % (rows + 1) ? unit(0, 1) : v) : range(cols).map(c => {
              const rest = range(rows).map(r => unit(c, r)), column = num(base, rows)
              return c >= at.cols ? literal(column, rest.map(v => v.k[0]))
                : rows > at.rows ? callOf(typeText(column), element(v, c), ...rest.slice(at.rows)) : trim(element(v, c), at.rows, rows)
            }))
          }
        }
        // Components in order, where the last argument may have too many. Matrices are made of either columns or scalars.
        const byScalar = cols > 1 && !from.every(f => f.cols < 2 && f.rows == rows), parts = []
        let left = cols * rows
        const add = (v, f, n) => {
          const take = Math.min(n, left)
          left -= take
          if (take) parts.push(convertTo(base, num(f.base, take), trim(v, n, take)))
        }
        args.forEach((v, i) => {
          const f = from[i]
          if (f.rows > 1 && (byScalar || f.cols > 1)) v = once(v)
          for (const c of range(f.cols)) {
            const column = f.cols > 1 ? element(v, c) : v
            if (byScalar && f.rows > 1) for (const r of range(f.rows)) add(swizzle(column, [r]), f, 1)
            else add(column, f, f.rows)
          }
        })
        return make(parts)
      }

      // ---- Built-in functions ----
      let derivatives = false
      const builtin = e => {
        const { name } = e.fn, t = e.type, types = e.args.map(a => a.type), [at, bt] = types, text = typeText(t)
        if (name == 'modf') {
          const [x, lv] = sequence([() => expr(e.args[0]), () => pin(true, () => lvalue(e.args[1]))]), { s } = temp(callOf(name, x))
          store(lv, atom(s + '.whole'))
          return atom(s + '.fract')
        }
        const args = exprs(e.args), [a, b, c] = args, op = COMPARISONS[name]
        if (op) return infix(a, op, b)
        const helped = (...body) => callOf(helper(`${name}_${typeText(at)}`, types.map(typeText), text, () => body), ...args)
        if (/BitsTo/.test(name)) return callOf(`bitcast<${text}>`, a)
        if (/^(dF|fw)/.test(name)) derivatives = true

        switch (name) {
          case 'atan': return callOf(b ? 'atan2' : name, ...args)
          case 'not': return prefix('!', a)
          case 'dFdy': return flipY ? callOf('dpdy', a) : prefix('-', callOf('dpdy', a))
          case 'mix': return types[2].base == 'bool' ? callOf('select', ...args) : callOf(name, ...args)
          case 'clamp': case 'smoothstep': {
            // Constant bounds in the wrong order are an error in WGSL, though reversed smoothstep() works everywhere.
            const at = +(name == 'clamp'), { k } = args[at + 1]
            if (k && args[at].k?.some((x, i) => x > k[i] || !at && x == k[i])) args[at] = temp(args[at])
          }
          case 'min': case 'max': case 'step': return callOf(name, ...args.map((v, i) => splat(v, types[i], t)))
          case 'mod': return callOf(helper('mod_' + text, [text, text], text, () => ['return _a - _b * floor(_a / _b);']), a, splat(b, bt, t))
          // Comparisons with NaN may be optimized away, so these look at the bits.
          case 'isnan': case 'isinf': {
            const u = num('uint', at.rows), n = x => literal(u, [x, x, x, x].slice(4 - at.rows)).s
            return helped(`return (bitcast<${typeText(u)}>(_a) & ${n(0x7fffffff)}) ${name == 'isnan' ? '>' : '=='} ${n(0x7f800000)};`)
          }
          case 'matrixCompMult': return matrixOperator('*', t, at, a, bt, b)
          case 'outerProduct': return callOf(helper(name + '_' + text, [at, bt].map(typeText), text, () => [`return ${text}(${range(t.cols).map(i => `_a * _b[${i}]`).join(', ')});`]), a, b)
          case 'inverse': return helped(...INVERSE[t.cols])
        }
        // WGSL has these for vectors only.
        if (at.rows < 2) switch (name) {
          case 'dot': return infix(a, '*', b)
          case 'normalize': return callOf('sign', a)
          case 'reflect': return helped('return _a - 2.0 * _b * _a * _b;')
          case 'faceforward': return helped('return select(-_a, _a, _c * _b < 0.0);')
          case 'refract': return helped('let _d = _b * _a;', 'let _r = 1.0 - _c * _c * (1.0 - _d * _d);',
            'return select(_c * _a - (_c * _d + sqrt(max(_r, 0.0))) * _b, 0.0, _r < 0.0);')
        }
        // packSnorm2x16 is pack2x16snorm
        return callOf(RENAMED[name] || name.replace(/(Half|.norm)2x16/, (_, f) => '2x16' + (f == 'Half' ? 'float' : f.toLowerCase())), ...args)
      }

      // ---- Textures ----
      const samplerPairs = new Map   // parameter -> path -> { t, s }: names of a texture and its sampler
      const textureNames = new Map   // key -> the same
      // The names for the sampler expression `e` followed by `path`, that of a member.
      const resolveSampler = (e, path) => {
        for (; e.object; e = e.object) path = (e.kind == 'index' ? `[${constantIndex(e)}]` : '.' + e.name) + path
        const v = canon(e.ref), { resources } = current, key = resourceKey(v) + path, entry = textures.get(key)
        if (samplerPairs.has(v)) return samplerPairs.get(v)[path]
        const names = memo(textureNames, key, () => ({ t: fresh() }))
        resources.add(entry)
        return {
          t: names.t,
          get s() {
            resources.add(entry.sampler)
            return names.s ||= fresh()
          }
        }
      }

      const texture = e => {
        const { name } = e.fn, { type } = e.args[0], { dim, base, shadow } = type, isArray = dim == '2DArray'
        const names = resolveSampler(e.args[0], ''), t = atom(names.t), [p0, ...rest] = exprs(e.args.slice(1))
        const size = dim == '3D' || dim == 'Cube' ? 3 : 2, vector = `vec${size}`
        const offsetText = v => {
          if (STRICT && !v.k) throw Error(`The offset of ${name}() is not a constant expression`)
          return literal(num('int', size), v.k)
        }
        if (name == 'textureSize') {
          const v = callOf(dim == '3D' ? 'vec3i' : 'vec2i', callOf('textureDimensions', t, p0))
          return isArray ? callOf('vec3i', v, callOf('i32', callOf('textureNumLayers', t))) : v
        }
        let p = p0, uv
        const part = (...indices) => swizzle(p, indices), xy = () => size > 2 ? part(0, 1, 2) : part(0, 1)
        if (/^texel/.test(name)) {
          if (isArray) p = once(p)
          uv = isArray ? xy() : p
          if (rest[1]) uv = infix(...runtime([uv]), '+', offsetText(rest[1]))
          return callOf('textureLoad', t, uv, ...isArray ? [part(2)] : [], rest[0])
        }

        const [, , proj, how, hasOffset] = TEXTURE.exec(name), vertex = stage == 'vertex'
        const detail = rest.splice(0, how == 'Grad' ? 2 : how ? 1 : 0), offset = hasOffset ? [offsetText(rest.shift())] : [], [bias] = rest
        if (proj) [p] = runtime([p])
        if (proj || shadow || isArray) {
          p = once(p)
          uv = xy()
          if (proj) uv = infix(uv, '/', part(e.args[1].type.rows - 1))
        }
        else uv = p
        const layer = isArray ? [atom(`i32(floor(${p.s}.z + 0.5))`)] : []

        if (base != 'float') {
          warnings.add(`Integer texture sampled with ${name}(): uses the nearest texel and clamp-to-edge, whatever the sampler says`)
          // Parameters: texture, coordinates, layer if any, level, offset if not a cube
          const cube = dim == 'Cube', i = cube ? 'vec2i' : vector + 'i', [l, o] = isArray ? ['_d', '_e'] : ['_c', '_d']
          return callOf(helper(`nearest_${base}_${dim}`, [textureType(type), vector + 'f', ...isArray ? ['i32'] : [], 'f32', ...cube ? [] : [i]], `vec4${base[0]}`, () => [
            ...cube ? ['let _m = abs(_b);', 'var _p = vec4f(_b.x * sign(_b.z), -_b.y, _m.z, 4.5 - 0.5 * sign(_b.z));', 'if (_m.x >= _m.y && _m.x >= _m.z) {',
              '_p = vec4f(-_b.z * sign(_b.x), -_b.y, _m.x, 0.5 - 0.5 * sign(_b.x));', '} else if (_m.y >= _m.z) {',
              '_p = vec4f(_b.x, _b.z * sign(_b.y), _m.y, 2.5 - 0.5 * sign(_b.y));', '}'] : [],
            `let _l = clamp(i32(round(${l})), 0, i32(textureNumLevels(_a)) - 1);`, `let _s = ${i}(textureDimensions(_a, _l));`,
            `return textureLoad(_a, clamp(${i}(floor(${cube ? '(_p.xy / _p.z * 0.5 + 0.5) * vec2f' : `_b * ${vector}f`}(_s)))${cube ? '' : ' + ' + o}, ${i}(), _s - 1), ${
              cube ? 'i32(_p.w), ' : isArray ? 'clamp(_c, 0, i32(textureNumLayers(_a)) - 1), ' : ''}_l);`
          ]), t, uv, ...layer, how == 'Lod' ? detail[0] : literal(FLOAT, [0]), ...cube ? [] : [offset[0] || atom(i + '()')])
        }

        let kind = how == 'Lod' || !how && vertex ? 'Level' : how || (bias ? 'Bias' : ''), extra = how ? detail : bias ? [bias] : vertex ? [literal(FLOAT, [0])] : []
        if (shadow) {
          if (how == 'Grad' || how && detail[0].k?.[0] !== 0) warnings.add(`${name}() with a ${type.name} reads level 0`)
          if (bias) warnings.add(`${name}() with a ${type.name} ignores the bias`)
          kind = how || vertex ? 'CompareLevel' : 'Compare'
          extra = [proj ? infix(part(2), '/', part(3)) : part(dim == '2D' ? 2 : 3)]
        }
        if (!how && !vertex) derivatives = true
        return callOf('textureSample' + kind, t, atom(names.s), uv, ...layer, ...extra, ...offset)
      }

      // ---- Calls of other functions ----
      // What each function uses. Code that can never run is not always written, so this can be less than what was found above.
      const uses = new Map, track = fn => uses.set(fn, current = { calls: new Set, resources: new Set })
      let current
      track()   // of undefined: the entry point and initialization
      const general = current, functionNames = new Map
      const call = ({ fn, args }) => {
        const { params, type } = fn, target = functionNames.get(fn), isVoid = type.kind == 'void'
        current.calls.add(fn)
        const values = sequence(args.map((a, i) => () => isOut(params[i]) ? pin(true, () => lvalue(a)) : hasData(a.type) ? expr(a) : atom('')))
        const after = [], passed = [], direct = new Set
        const pointers = values.map(({ lv, v }) => {
          // Variables of this function can be passed as they are, if only once. Everything else is copied in and out.
          if (!lv || !locals.has(v) || direct.has(v)) return
          direct.add(v)
          const place = read(v)
          return place.pointer || '&' + place.s
        })
        const copies = values.some((v, i) => v.lv && !pointers[i])
        values.forEach((v, i) => {
          const { type, quals } = params[i]
          for (const { path, type: { base } } of samplersIn(type)) {
            const pair = resolveSampler(args[i], path)
            passed.push(atom(pair.t))
            if (base == 'float') passed.push(atom(pair.s))
          }
          if (!hasData(type)) return
          if (v.lv && !pointers[i]) {
            const name = fresh()
            push(`var ${name}: ${typeText(type)}${quals.inout ? ` = ${fetch(v).s}` : ''};`)
            after.push([v, atom(name)])
            passed.push(atom('&' + name))
          }
          else passed.push(v.lv ? atom(pointers[i]) : copies && !v.st ? temp(v) : v)
        })
        let result = target.call ? { s: `(${target(...passed.map(v => v.s))})`, p: 9, fx: true } : { s: `${target}(${join(passed)})`, p: 9, fx: true, call: true }
        if (after.length) {
          if (isVoid) push(result.s + ';')
          result = isVoid ? null : temp(result)
          for (const [lv, v] of after) store(lv, v)
        }
        return result
      }

      // ---- Expressions ----
      const expr = e => {
        const { kind, op, type, object } = e
        if (isHost(e)) return fromHost(host(e), type, isRowMajor(e), kind == 'index')
        switch (kind) {
          case 'const': return literal(type, [].concat(e.value).map(Number))
          case 'ref': return read(canon(e.ref))
          case 'unary': return unary(e)
          case 'binary': {
            if (op == ',') return effect(e.left), expr(e.right)
            if (op == '&&' || op == '||') return logic(e)
            const [l, r] = exprs([e.left, e.right])
            return binary(op, type, e.left.type, l, e.right.type, r)
          }
          case 'assign': return assign(e, true)
          case 'cond': return conditional(e)
          case 'swizzle': return swizzle(expr(object), e.indices)
          case 'field': {
            const o = expr(object)
            return merge([o], `${primary(o)}.${fieldName(object.type, e.index)}`)
          }
          case 'index': {
            // Reads the element after evaluating the index, which avoids copying the array, if the index cannot change it.
            const v = root(object)
            const [o, i] = impure.has(e.index) && v && !writes(e.index, v) ? [pin(true, () => expr(object)), expr(e.index)] : exprs([object, e.index])
            return merge([o, i], `${primary(o)}[${i.s}]`)
          }
          case 'construct': return construct(e)
        }
        return isLanguage(e.fn) ? e.args[0].type.dim ? texture(e) : builtin(e) : call(e)
      }
      // Evaluates an expression for its side effects.
      const effect = e => {
        if (e.kind == 'assign') assign(e)
        else if (e.op == ',') effect(e.left), effect(e.right)
        else {
          const v = impure.has(e) && expr(e)
          if (v?.fx) push(`${v.call ? '' : '_ = '}${v.s};`)
        }
      }

      // ---- Statements ----
      let returnType
      const hoisted = new Set
      const statements = list => {
        for (const n of list) {
          statement(n)
          if (isJump(n)) return   // the rest is never reached
        }
      }
      // The lines of a list of statements in a scope of its own.
      const block = list => capture(() => statements(list))[1]
      const variable = v => {
        const { type, name } = v, constant = v.quals.const && finite(v.value), k = constant ? v.value : undefined
        if (constant && hoisted.has(v)) return
        const value = k ? literal(type, k) : v.init && expr(v.init), set = value ? ` = ${value.s};` : ';'
        if (hoisted.has(v)) return value && push(places.get(v).s + set)
        const here = fresh(), fixed = !assigned.has(v)
        places.set(v, { ...atom(here, k), st: fixed })
        push(`${k ? 'const' : fixed && value && type.cols == 1 ? 'let' : 'var'} ${here}: ${typeText(type)}${set}`)
      }

      const loop = n => {
        const [, init] = capture(() => n.init.forEach(statement)), [test, before] = capture(() => n.test && expr(n.test))
        const [body, update] = [capture(() => statements(n.body))[1], capture(() => n.update && effect(n.update))[1]]
        if (!init[1] && !before[0] && !update[1] && !/^const/.test(init[0]) && !/^(let|var)/.test(update[0]))
          return push(!init[0] && !update[0] && test ? `while (${test.s}) {`
            : `for (${init[0] || ';'}${test ? ' ' + test.s : ''};${update[0] ? ' ' + update[0].slice(0, -1) : ''}) {`, ...body, '}')
        const lines = ['loop {', ...before, ...test ? [`if (${prefix('!', test).s}) {`, 'break;', '}'] : [], ...body,
          ...update[0] ? ['continuing {', ...update, '}'] : [], '}']
        push(...init[0] ? ['{', ...init, ...lines, '}'] : lines)
      }

      const switchCases = ({ value, cases }) => {
        const v = expr(value), labels = [], lines = []
        // The whole switch is one scope in GLSL, so a variable can be declared in one case and used in the next.
        for (const c of cases) for (const v of c.body) if (v.kind == 'var' && cases.some(d => d != c && some(d, r => r.ref == v))) {
          hoisted.delete(v)
          if (v.quals.const && finite(v.value)) variable(v)
          else {
            const name = fresh()
            places.set(v, { s: name, p: 9 })
            push(`var ${name}: ${typeText(v.type)};`)
          }
          hoisted.add(v)
        }
        cases.forEach(({ test, body }, i) => {
          labels.push(test == null ? 'default' : scalarText(value.type.base, test))
          if (!body.length && cases[i + 1]) return
          // WGSL cases do not fall through, so the statements that follow are repeated.
          for (let j = i + 1; cases[j] && completes(body); j++) body = [...body, ...cases[j].body]
          const end = body.findIndex(s => s.kind == 'break')
          lines.push(`${labels[1] || labels[0] != 'default' ? 'case ' : ''}${labels.splice(0).join(', ')}: {`, ...block(end < 0 ? body : body.slice(0, end)), '}')
        })
        if (cases.every(c => c.test != null)) lines.push('default: {', '}')
        push(`switch (${v.s}) {`, ...lines, '}')
      }

      const giveUp = () => push(returnType.kind == 'void' ? 'return;' : `return ${typeText(returnType)}();`)
      const statement = n => {
        switch (n.kind) {
          case 'var': return variable(n)
          case 'block': return push('{', ...block(n.body), '}')
          case 'if': {
            push(`if (${expr(n.test).s}) {`, ...block(n.then))
            const [first, ...rest] = block(n.else)
            if (n.else.length == 1 && n.else[0].kind == 'if' && /^if/.test(first)) return push('} else ' + first, ...rest)
            return push(...first ? ['} else {', first, ...rest] : [], '}')
          }
          case 'for': return loop(n)
          case 'do': {
            const body = block(n.body), [test, before] = capture(() => expr(n.test))
            return push('loop {', ...body, 'continuing {', ...before, `break if ${prefix('!', test).s};`, '}', '}')
          }
          case 'switch': return switchCases(n)
          case 'return': return push(n.value ? `return ${expr(n.value).s};` : 'return;')
          case 'break': case 'continue': return push(n.kind + ';')
          // WGSL continues as a helper invocation, which could keep a loop from ending.
          case 'discard': return push('discard;'), giveUp()
        }
        effect(n)
      }

      const functionLines = new Map
      const writeFunction = fn => {
        const params = []
        track(fn)
        returnType = fn.type
        const [, lines] = capture(() => {
          for (const p of fn.params) {
            const pairs = {}, t = p.type
            for (const { path, type } of samplersIn(t)) {
              const pair = pairs[path] = { t: fresh() }
              params.push(`${pair.t}: ${textureType(type)}`)
              if (type.base == 'float') params.push(`${pair.s = fresh()}: ${samplerType(type)}`)
              samplerPairs.set(p, pairs)
            }
            if (!hasData(t)) continue
            const name = fresh(), text = typeText(t), changed = assigned.has(p)
            places.set(p, isOut(p) ? { s: `(*${name})`, p: 9, pointer: name } : { ...atom(name), st: !changed })
            if (isOut(p)) params.push(`${name}: ptr<function, ${text}>`)
            else if (changed) {   // parameters are immutable in WGSL
              const from = fresh()
              params.push(`${from}: ${text}`)
              push(`var ${name}: ${text} = ${from};`)
            }
            else params.push(`${name}: ${text}`)
          }
          statements(fn.body)
          if (fn.type.kind != 'void' && completes(fn.body)) giveUp()
        })
        functionLines.set(fn, [`fn ${functionNames.get(fn)}(${params.join(', ')}) ${fn.type.kind == 'void' ? '' : `-> ${typeText(fn.type)} `}{`, ...lines, '}', ''])
        current = general
      }

      // ---- The module ----
      const defaultType = { ...defaults.type, fields: defaults.type.fields.map((f, i) => ({ ...f, type: types.get([...uniforms.keys()][i]) || f.type })) }
      types.set('', defaultType)
      for (const t of ir.structs) if (globals.every(v => !v.quals.uniform || v.type != t && v.type.of != t) && !samplersIn(t)[0]) typeText(t)
      for (const fn of reachable) {
        let target = fn.body && fresh()
        if (!target) {
          target = functions[signature(fn)] ?? functions[fn.name] ?? ((!STRICT || inPrelude(fn.name)) && fn.name)
          if (STRICT && !target) throw Error(`Function '${signature(fn)}' has no body: define it in options.functions or options.prelude`)
        }
        functionNames.set(fn, target)
      }
      for (const v of globals) if (used.has(v) && !v.quals.uniform) read(v)
      for (const fn of reachable) if (fn.body) writeFunction(fn)

      // Globals whose initial value is not a constant expression in WGSL.
      let initFunction = null
      const [, initial] = capture(() => {
        for (const v of globals) if (used.has(v) && v.init && !finite(v.value) && !(v.quals.const && v.value))
          push(`${read(v).s} = ${(v.value ? literal(v.type, v.value) : expr(v.init)).s};`)
      })
      if (initial[0]) initial.unshift(`fn ${initFunction = fresh()}() {`), initial.push('}', '')

      // ---- Entry point ----
      const entry = []
      // The parts of a variable that each take a location: [path, type]
      const leaves = (t, path = '') => t.of ? range(t.size).flatMap(i => leaves(t.of, `${path}[${i}]`))
        : t.fields ? t.fields.flatMap((f, i) => leaves(f.type, `${path}.${fieldName(t, i)}`))
        : t.cols > 1 ? range(t.cols).map(i => [`${path}[${i}]`, num('float', t.rows)]) : [[path, t]]
      if (stage) {
        const inputs = [], outputs = [], before = [], after = [], input = fresh(), output = fresh()
        // Adds a member to one of the two structs and returns how to write it.
        const field = (fields, attribute, type) => {
          const name = shortName(fields.length)
          fields.push(`@${attribute} ${name}: ${type},`)
          return `${fields == inputs ? input : output}.${name}`
        }
        const each = (v, location, quals, f) => leaves(v.type).forEach(([path, type], i) =>
          f(`location(${location + i})${!quals ? '' : quals.flat || type.base != 'float' ? ' @interpolate(flat)' : quals.centroid ? ' @interpolate(perspective, centroid)' : ''}`,
            type, read(v).s + path))
        const receive = (v, location, quals) => used.has(v) && each(v, location, quals, (attribute, type, to) =>
          before.push(`${to} = ${field(inputs, attribute, typeText(type))};`))
        const system = (name, attribute, type, value) => {
          const v = gl(name)
          if (v) before.push(`${read(v).s} = ${value(field(inputs, `builtin(${attribute})`, type))};`)
        }

        if (stage == 'vertex') {
          for (const v of io('in')) receive(v, attributes[v.name])
          system('gl_VertexID', 'vertex_index', 'u32', s => `i32(${s})`)
          system('gl_InstanceID', 'instance_index', 'u32', s => `i32(${s})`)
          const to = field(outputs, 'builtin(position)', 'vec4f'), position = gl('gl_Position')
          outputs[0] = invariant + outputs[0]
          if (position) {
            const { s } = read(position)
            after.push(`${to} = vec4f(${s}.x, ${flipY ? '-' : ''}${s}.y, ${convertDepth ? `(${s}.z + ${s}.w) * 0.5` : s + '.z'}, ${s}.w);`)
          }
          if (gl('gl_PointSize')) warnings.add('gl_PointSize is ignored: points are one pixel in WebGPU')
          for (const v of io('out')) {
            const varying = varyings.get(v.name)
            if (varying) each(v, varying.location, varying.quals, (attribute, type, from) =>
              after.push(`${field(outputs, attribute, typeText(type))} = ${from};`))
          }
        }
        else {
          for (const v of io('in')) receive(v, varyings.get(v.name)?.location, varyings.get(v.name)?.quals)
          system('gl_FragCoord', 'position', 'vec4f', s => height ? `vec4f(${s}.x, ${uniform(uniforms.size - 1)} - ${s}.y, ${s}.zw)` : s)
          system('gl_FrontFacing', 'front_facing', 'bool', s => s)
          const point = gl('gl_PointCoord'), depth = gl('gl_FragDepth')
          if (point) {
            before.push(`${read(point).s} = vec2f(0.5);`)
            warnings.add('gl_PointCoord is always 0.5: points are one pixel in WebGPU')
          }
          for (const v of io('out')) each(v, targets[v.name], null, (attribute, { base, rows }, from) => {
            // Targets need at least as many components as their format has.
            const vector = 'vec4' + base[0], rest = ['0', '0', '1'].slice(rows - 1)
            after.push(`${field(outputs, attribute, vector)} = ${rest[0] ? `${vector}(${[from, ...rest].join(', ')})` : from};`)
          })
          if (depth) after.push(`${field(outputs, 'builtin(frag_depth)', 'f32')} = ${read(depth).s};`)
        }

        const [In, Out] = [inputs, outputs].map(fields => {
          if (!fields[0]) return
          const name = fresh()
          entry.push(`struct ${name} {`, ...fields, '}', '')
          return name
        })
        entry.push('@' + stage, `fn ${entryPoint}(${In ? `${input}: ${In}` : ''}) ${Out ? `-> ${Out} ` : ''}{`, ...before,
          ...initFunction ? [initFunction + '();'] : [], functionNames.get(main) + '();', ...Out ? [`var ${output}: ${Out};`, ...after, `return ${output};`] : [], '}')
        general.calls.add(main)
      }

      const reached = new Set(stage ? [undefined] : uses.keys()), here = new Set
      for (const fn of reached) {   // grows on the way
        const { calls, resources } = uses.get(fn) || { calls: [], resources: [] }
        for (const called of calls) reached.add(called)
        for (const resource of resources) {
          here.add(resource)
          resource.used = true
        }
      }

      // Gives the code, once the resources have binding numbers.
      return [() => {
        const resources = [], declare = ({ binding }, kind, name, type) => resources.push(`@group(${group}) @binding(${binding}) var${kind} ${name}: ${type};`)
        for (const [key, b] of blocks) if (here.has(b)) declare(b, '<uniform>', bufferNames.get(key), hostText(types.get(key), b.rm))
        for (const [key, t] of textures) if (here.has(t)) {
          const names = textureNames.get(key)
          declare(t, '', names.t, textureType(t.type))
          if (here.has(t.sampler)) declare(t.sampler, '', names.s, samplerType(t.type))
        }
        return (derivatives ? 'diagnostic(off, derivative_uniformity);\n\n' : '') + (prelude && prelude.trim() + '\n\n')
          + print([...declarations, ...section(resources), ...section(globalLines), ...helpers, ...initial,
            ...[...functionLines].flatMap(([fn, lines]) => reached.has(fn) ? lines : []), ...entry]).trimEnd() + '\n'
      }, initFunction, Object.fromEntries([...reachable].filter(fn => fn.body).map(fn => [signature(fn), functionNames.get(fn)]))]
    }
    return { stage, used, io, write }
  }

  const modules = sources.map(load), linked = modules.length > 1
  const variablesOf = (stage, kind) => modules.flatMap(m => m.stage == stage ? m.io(kind) : [])
  const readOf = stage => variablesOf(stage, 'in').filter(v => modules.at(stage == 'vertex' ? 0 : -1).used.has(v))
  if (height) uniforms.set(height.name, height)
  defaults.type.fields = [...uniforms.values()]

  const outs = variablesOf('vertex', 'out'), ins = readOf('fragment')
  attributes = assignLocations(variablesOf('vertex', 'in'))
  targets = assignLocations(variablesOf('fragment', 'out'))
  if (STRICT && linked) for (const v of ins) {
    const from = outs.find(o => o.name == v.name)
    if (!from) throw Error(`The vertex shader does not declare '${v.name}'`)
    if (from.type.name != v.type.name) throw Error(`'${v.name}' has different types in the two stages`)
  }
  // With both stages, only what the fragment shader reads, with its qualifiers, as they have to match.
  const at = linked ? assignLocations(outs.filter(o => ins.some(v => v.name == o.name))) : given || assignLocations([...outs, ...variablesOf('fragment', 'in')])
  for (const { name, quals } of linked ? outs.flatMap(o => ins.filter(v => v.name == o.name)) : outs[0] ? outs : ins) {
    if (at[name] != null) varyings.set(name, { location: at[name], quals })
    else if (STRICT && !outs[0]) throw Error(`No location for '${name}' in options.varyings`)
  }

  const written = modules.map(m => m.write())
  let binding = 0
  const list = (vars, at) => vars.map(({ name, type }) => ({ name, type: type.name, location: at[name] }))
  const info = {
    buffers: [...blocks.values()].filter(b => b.used).map(b => {
      const { align, ...layout } = std140(b.type, b.rm)
      return { name: b.name, type: b.type.name, group, binding: b.binding = binding++, ...layout }
    }),
    textures: [...textures.values()].filter(t => t.used).map(t => ({
      name: t.name, type: t.type.name, group, binding: t.binding = binding++, samplerBinding: t.sampler.used ? t.sampler.binding = binding++ : null,
      sampleType: t.type.shadow ? 'depth' : { float: 'float', int: 'sint', uint: 'uint' }[t.type.base], viewDimension: textureShape(t.type)
    })),
    attributes: list(readOf('vertex'), attributes), targets: list(variablesOf('fragment', 'out'), targets),
    varyings: Object.fromEntries([...varyings].map(([name, v]) => [name, v.location])), warnings: [...warnings]
  }
  return { codes: written.map(([finish]) => finish()), initFunction: written[0][1], names: written[0][2], info }
}

// -> { code, initFunction, names, buffers, textures, attributes, targets, varyings, warnings }
const toWGSL = (ir, options = {}) => {
  const { stage } = options
  if (STRICT && stage && !/^(vertex|fragment)$/.test(stage)) throw Error(`Unknown stage '${stage}'`)
  const { codes: [code], initFunction, names, info } = compile([[ir, stage]], options)
  return stage ? { code, initFunction: null, ...info } : { code, initFunction, names, ...info }
}

// -> { vertex, fragment, buffers, textures, attributes, targets, varyings, warnings }
const linkWGSL = (vertexIR, fragmentIR, options = {}) => {
  const { codes: [vertex, fragment], info } = compile([[vertexIR, 'vertex'], [fragmentIR, 'fragment']], options)
  return { vertex, fragment, ...info }
}
return { toWGSL }
})()
return { define, parse, builtins, toWGSL }
}
// ---- End of glerse ----
$.Gamma = async (can = document.createElement('canvas'), $ = {}, flags = 15) => {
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
$.wgpu = device
$.gpu = gpu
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
const WGSL_DEPTH = `fn GL_enc(d: f32) -> f32 { return f32((bitcast<u32>(clamp(d, 0., 1.))+32u)>>6u)/16777215.; }
fn GL_dec(x: f32) -> f32 { return bitcast<f32>(u32(round(clamp(x, 0., 1.)*16777215.))<<6u); }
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
	const {p, ch} = f
	if(f.dep){ for(let i = data.length; i--;) data[i] = 1e-19/data[i]; return data }
	if(!p) return data
	if(p == 1 || p == 5){
		const C = p == 5 ? F32 : data.constructor, out = new C(n*ch)
		for(let i = 0, j = 0; i < out.length; i++, j++){
			if(ch == 3 && (j&3) == 3) j++
			out[i] = p == 5 ? fromHalf(data[j]) : data[j]
		}
		return out
	}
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
	mipModule ??= device.createShaderModule({code: `@group(0)@binding(0) var s: texture_2d<f32>;
@vertex fn v(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f { return vec4f(f32(i&1u)*4.-1., f32(i>>1u)*4.-1., 0., 1.); }
@fragment fn f(@builtin(position) p: vec4f) -> @location(0) vec4f {
	let d = vec2i(textureDimensions(s))-1; let c = vec2i(p.xy)*2;
	return (textureLoad(s, min(c, d), 0) + textureLoad(s, min(c+vec2i(1,0), d), 0) + textureLoad(s, min(c+vec2i(0,1), d), 0) + textureLoad(s, min(c+vec2i(1,1), d), 0))*.25;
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
		alphaModule ??= device.createShaderModule({code: `@vertex fn v(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f { return vec4f(f32(i&1u)*4.-1., f32(i>>1u)*4.-1., 0., 1.); }
@fragment fn f() -> @location(0) vec4f { return vec4f(0., 0., 0., 1.); }`})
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

// Depth textures can't be written by copies (and encoded ones can't be read either): pasteData()/readData() go through r32float with a full-screen draw
// The uniform holds (offset x, offset y, encoded, 0)
const dpMods = {}, dpLayouts = {}, dpPipes = new Map()
const dpSetup = (kind, f) => {
	if(!dpMods[kind]){
		const vs = `@group(0)@binding(1) var<uniform> o: vec4i;
@vertex fn v(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f { return vec4f(f32(i&1u)*4.-1., f32(i>>1u)*4.-1., 0., 1.); }\n` + WGSL_DEPTH
		dpMods[kind] = device.createShaderModule({code: kind == 'r' ? vs + `@group(0)@binding(0) var s: texture_depth_2d;
@fragment fn f(@builtin(position) p: vec4f) -> @location(0) vec4f { let d = textureLoad(s, vec2i(p.xy)+o.xy, 0); return vec4f(select(d, GL_dec(d), o.z != 0), 0., 0., 0.); }`
			: vs + `@group(0)@binding(0) var s: texture_2d<f32>;
@fragment fn f(@builtin(position) p: vec4f) -> @builtin(frag_depth) f32 { let d = 1e-19/textureLoad(s, vec2i(p.xy)+o.xy, 0).x; return select(d, GL_enc(d), o.z != 0); }`})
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
		const vs = `@group(0)@binding(1) var<uniform> o: vec4i;
@vertex fn v(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f { return vec4f(f32(i&1u)*4.-1., f32(i>>1u)*4.-1., 0., 1.); }\n`
		scMods = {}
		for(const m of [0, 1]){
			scMods['u'+m] = device.createShaderModule({code: vs + `@group(0)@binding(0) var s: texture${m ? '_multisampled' : ''}_2d<u32>;
@fragment fn f(@builtin(position) p: vec4f) -> @location(0) vec4u { return textureLoad(s, vec2i(p.xy)+o.xy, 0); }`})
			scMods['d'+m] = device.createShaderModule({code: vs + `@group(0)@binding(0) var s: texture_depth${m ? '_multisampled' : ''}_2d;
@fragment fn f(@builtin(position) p: vec4f) -> @builtin(frag_depth) f32 { return textureLoad(s, vec2i(p.xy)+o.xy, 0); }`})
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
		if(f.enc) return depthRead(t, x, y, l, w, h, d, mip)
		return performRead(f, w, h, d, (e, dst) => {
			e.copyTextureToBuffer({texture: t.tex, mipLevel: mip, origin: [x, y, l], aspect: f.dep ? 'depth-only' : 'all'}, dst, [w, h, d])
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
	if(f.enc) return depthRead(this, x, y, 0, w, h, 1, 0)
	return performRead(f, w, h, 1, (e, dst) => {
		e.copyTextureToBuffer({texture: this.tex, origin: [x, y, 0], aspect: f.dep ? 'depth-only' : 'all'}, dst, [w, h, 1])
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
	const cw = cull == 1
	p = device.createRenderPipeline({
		layout: s.g3 ? layout3(s, m3).layout : s.v.layout,
		vertex: { module: s.v.mod, entryPoint: persp ? 'GL_vp' : 'GL_vm', buffers: [
			{ arrayStride: (matW*rows+A)*4, stepMode: 'instance', attributes: instAttrs },
			{ arrayStride: vc*4, stepMode: 'vertex', attributes: vAttrs }
		]},
		// Encoded depth must be written by the shader, but only matters if depth is tested or written (otherwise keep early depth testing)
		fragment: { module: s.v.mod, entryPoint: ds?.enc && m&1792 ? 'GL_fmE' : s.fd && !ds?.dep ? 'GL_fmN' : 'GL_fm', targets },
		primitive: { topology, stripIndexFormat: strip && ifmt ? ifmt : undefined, cullMode: cull ? 'back' : 'none', frontFace: cw != t.flip ? 'cw' : 'ccw' },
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
		t.cf.forEach((f, k) => { if(f && !f.int) outs += `@location(${k}) c${k}: vec4f,` })
		const code = `@group(0)@binding(0) var<uniform> c: vec4f;
@vertex fn v(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f { return vec4f(f32(i&1u)*4.-1., f32(i>>1u)*4.-1., 0., 1.); }
${outs ? `struct O{${outs}}
@fragment fn f() -> O { var o: O; ${t.cf.map((f, k) => f && !f.int ? `o.c${k} = c;` : '').join('')} return o; }` : '@fragment fn f(){}'}`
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
	resetTo(m){ this.a=m.a;this.b=m.b;this.c=m.c;this.d=m.d;this.e=m.e;this.f=m.f;this._mask=m._mask;this._sh=m._sh;this._shp=m._shp }
	reset(a=1,b=0,c=0,d=1,e=0,f=0){ if(typeof a=='object')({a,b,c,d,e,f}=a);this.a=a;this.b=b;this.c=c;this.d=d;this.e=e;this.f=f;this._mask=324306959;this._sh=$.Shader.DEFAULT;this._shp=geo2 }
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
	resetTo(m){ this.a=m.a;this.b=m.b;this.c=m.c;this.d=m.d;this.e=m.e;this.f=m.f;this.g=m.g;this.h=m.h;this.i=m.i;this._mask=m._mask;this._sh=m._sh;this._shp=m._shp }
	reset(a=1,b=0,c=0,d=0,e=1,f=0,g=0,h=0,i=1){ if(typeof a=='object')({a,b,c,d,e,f,g,h,i}=a);this.a=a;this.b=b;this.c=c;this.d=d;this.e=e;this.f=f;this.g=g;this.h=h;this.i=i;this._mask=324306959;this._sh=$.Shader.DEFAULT;this._shp=geo2 }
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
	resetTo(m){ this.a=m.a;this.b=m.b;this.c=m.c;this.d=m.d;this.e=m.e;this.f=m.f;this.g=m.g;this.h=m.h;this._mask=m._mask;this._sh=m._sh;this._shp=m._shp }
	reset(a=1,b=0,c=0,d=1,e=0,f=0,g=0,h=0){ if(typeof a=='object')({a,b,c,d,e,f,g,h}=a);this.a=a;this.b=b;this.c=c;this.d=d;this.e=e;this.f=f;this.g=g;this.h=h;this._mask=324306959;this._sh=$.Shader.COLOR_3D_XZ;this._shp=geo3 }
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
	resetTo(m){ this.a=m.a;this.b=m.b;this.c=m.c;this.d=m.d;this.e=m.e;this.f=m.f;this.g=m.g;this.h=m.h;this.i=m.i;this.j=m.j;this.k=m.k;this.l=m.l;this._mask=m._mask;this._sh=m._sh;this._shp=m._shp }
	reset(a=1,b=0,c=0,d=0,e=1,f=0,g=0,h=0,i=1,j=0,k=0,l=0){ if(typeof a=='object')({a,b,c,d,e,f,g,h,i,j,k,l}=a);this.a=a;this.b=b;this.c=c;this.d=d;this.e=e;this.f=f;this.g=g;this.h=h;this.i=i;this.j=j;this.k=k;this.l=l;this._mask=324306959;this._sh=$.Shader.COLOR_3D_XZ;this._shp=geo3 }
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
	REVERSE_SUBTRACT: 1017985,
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
	for(let k = 0; k < nF; k++) s += `@group(1)@binding(${k}) var GL_f${k}: texture_2d_array<f32>;@group(1)@binding(${32+k}) var GL_s${k}: sampler;\n`
	for(let k = 0; k < nD; k++) s += `@group(1)@binding(${64+k}) var GL_d${k}: texture_2d_array<f32>;\n`
	for(let k = 0; k < nI; k++) s += `@group(1)@binding(${96+k}) var GL_i${k}: texture_2d_array<u32>;\n`
	// Nearest sampling for textures that cannot be filtered, with the texture's wrapping mode
	if(nD+nI) s += `fn GL_wr(c: i32, n: i32, m: i32) -> i32 { if(m == 1){ return ((c%n)+n)%n; } if(m == 2){ let p = 2*n; let k = ((c%p)+p)%p; return select(k, p-1-k, k >= n); } return clamp(c, 0, n-1); }
fn GL_lc(d: vec2u, L: u32, u: i32, p: vec3f) -> vec3i { let s = vec2i(d); let c = vec2i(floor(p.xy*vec2f(d))); let w = (u>>24)&15; return vec3i(GL_wr(c.x, s.x, w&3), GL_wr(c.y, s.y, w>>2), clamp(i32(round(p.z)), 0, i32(L)-1)); }\n`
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
	if(nD) s += `fn GL_dd(v: vec4f, u: i32) -> vec4f { if(((u>>28)&1) != 0){ return vec4f(GL_dec(v.x), v.yzw); } return v; }\n`
	for(let k = 0; k < nI; k++){
		const j = nF+nD+k, T = 'GL_i'+k
		uc += `case ${j}:${near(T, false)}`
		up += `case ${j}:{return textureLoad(${T},p.xy,p.z,l);}`
		sz += `case ${j}:${size(T)}`
	}
	if(nF+nD || wf) s += `fn fGetColor(u: i32, p: vec3f) -> vec4f {${sw(fc, 'vec4f(0.)')}}
fn fGetPixel(u: i32, p: vec3i, l: i32) -> vec4f {${sw(fp, 'vec4f(0.)')}}
fn dGetValue(u: i32, p: vec3f) -> f32 { return 1e-19/fGetColor(u, p).x; }
fn dGetPixel(u: i32, p: vec3i, l: i32) -> f32 { return 1e-19/fGetPixel(u, p, l).x; }\n`
	if(nI || wi) s += `fn uGetColor(u: i32, p: vec3f) -> vec4u {${sw(uc, 'vec4u(0u)')}}
fn uGetPixel(u: i32, p: vec3i, l: i32) -> vec4u {${sw(up, 'vec4u(0u)')}}
fn iGetColor(u: i32, p: vec3f) -> vec4i { return bitcast<vec4i>(uGetColor(u, p)); }
fn iGetPixel(u: i32, p: vec3i, l: i32) -> vec4i { return bitcast<vec4i>(uGetPixel(u, p, l)); }\n`
	s += `fn getSize(u: i32, l: i32) -> vec3i {${sw(sz, 'vec3i(0)')}}\n`
	return s
}
// A COLOR/FCOLOR/ICOLOR/UCOLOR param or uniform: v is the texture (or < 0 for a flat color), d the crop (or flat color)
const colorFn = (name, t, v, d) => {
	const T = t==14 ? 'vec4i' : t==15 ? 'vec4u' : 'vec4f', G = t==14 ? 'iGetColor' : t==15 ? 'uGetColor' : 'fGetColor'
	return `fn ${name}(uv: vec2f) -> ${T} { let v = ${v}; let d = ${d}; if(v < 0){ return ${t==15 ? 'd' : `bitcast<${T}>(d)`}; } let c = bitcast<vec4f>(d); return ${G}(v, vec3f(uv*c.zw+c.xy, f32((v>>8)&65535))); }\n`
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
	let vi = `@location(0) m0: vec${matW}f, @location(1) m1: vec${matW}f`, vo = '@builtin(position) GL_p: vec4f, @location(0) v0: vec4f', copy = '', vbody = ''
	const fields = ['i.m0', 'i.m1']
	for(let k = 0; k < nA; k++) vi += `, @location(${3+k}) a${k}: ${chunkType(k, attrs)}`, fields.push('i.a'+k), copy += `o.a${k}=i.a${k};`
	for(let k = 0; k < nV; k++) vi += `, @location(${3+nA+k}) o${k}: ${chunkType(k, vc)}`, fields.push('i.o'+k)
	let loc = 1
	for(let k = 1; k < vertex.nl; k++) vo += `, @location(${loc++}) v${k}: vec4f`
	for(let k = 0; k < vertex.nf; k++) vo += `, @location(${loc++}) @interpolate(flat) V${k}: vec4u`
	for(let k = 0; k < nA; k++) vo += `, @location(${loc++}) @interpolate(flat) a${k}: ${chunkType(k, attrs)}`
	for(const it of vertex.items){
		const u = comps('i.o', it.src, it.sz, vc, `vec${it.sz}u`), V = it.flat ? 'V' : 'v'
		vbody += it.flat ? `let GL_t${it.id}=${u};` : `let GL_t${it.id}=bitcast<${it.sz==1?'f32':`vec${it.sz}f`}>(${u});`
		for(let j = 0; j < it.sz; j++){ const c = it.dst+j; vbody += `o.${V}${c>>2}.${'xyzw'[c&3]}=GL_t${it.id}${it.sz>1?'.'+'xyzw'[j]:''};` }
		gdecl.push(`${glType(it.t, it.sz)} vparam${it.id};`)
		defs['vparam'+it.id] = it.flat ? typed(it.t, it.sz, comps('GL_I.V', it.dst, it.sz, Infinity, `vec${it.sz}u`)) : comps('GL_I.v', it.dst, it.sz, Infinity, `vec${it.sz}f`)
	}
	const P = 2+three
	const vsh = `struct GL_VI{${vi}}
struct GL_VIP{${vi}, @location(2) m2: vec${matW}f}
struct GL_VO{${vo}}
struct GL_VPB{s: vec4f, y: vec4f}
@group(0)@binding(0) var<uniform> GL_VP: GL_VPB;
fn GL_v(i: GL_VI, m2: vec${matW}f) -> GL_VO{
	var o: GL_VO;
	let p = bitcast<vec${P}f>(${comps('i.o', 0, P, vc, `vec${P}u`)});
	let q = vec${matW}f(1., p);
	let w = dot(q, m2);
	o.GL_p = vec4f(dot(q, i.m0)*GL_VP.s.x+w*GL_VP.s.y, dot(q, i.m1)*GL_VP.s.z+w*GL_VP.s.w, 1e-19, w);
	o.v0 = vec4f(p, ${three ? '' : '0., '}w);
	${copy}${vbody}
	return o;
}
@vertex fn GL_vm(i: GL_VI) -> GL_VO{ return GL_v(i, vec${matW}f(1.${', 0.'.repeat(matW-1)})); }
@vertex fn GL_vp(i: GL_VIP) -> GL_VO{ return GL_v(GL_VI(${fields}), i.m2); }
`
	// Fragment stage
	Object.assign(defs, {color: 'color0', pos: three ? 'GL_I.v0.xyz' : 'GL_I.v0.xy', depth: 'GL_I.v0.w', yDir: 'GL_VP.y.x', getColor: 'fGetColor', getPixel: 'fGetPixel'}, defs)
	const usesDepth = glsl !== null ? /\b(setDepth|gl_FragDepth)\b/.test(glsl) : /\bsetDepth\b/.test(src)
	const ff = glsl !== null && /\bgl_FrontFacing\b/.test(glsl)
	const otypes = outputs.map(o => o==16||o==32)
	const prelude = `${vsh}
var<private> GL_I: GL_VO;
${otypes.map((u, k) => `var<private> color${k}: vec4${u?'u':'f'};`).join('')}
${usesDepth ? 'var<private> GL_D: f32;\nfn setDepth(f: f32){ GL_D = 1e-19/f; }' : ''}${ff ? '\nvar<private> GL_FF: bool;' : ''}
${un ? `struct GL_UB{u: array<vec4u, ${un}>}\n@group(2)@binding(0) var<uniform> GL_U: GL_UB;` : ''}
${WGSL_DEPTH}`
	// Every name that texFns() can declare, for glerse to keep clear of
	const allTex = texFns(nT, nT, nT, true, true)
	let user, mainFn = 'main', g3 = null
	if(glsl === null) user = preprocess(src, defs)
	else{
		glerse ??= loadGlerse()
		otypes.forEach((u, k) => { gdecl.push(`${u?'u':''}vec4 color${k};`); gvars['color'+k] = 'color'+k })
		gdecl.push(`${three ? 'vec3' : 'vec2'} pos;float depth;void setDepth(float);`)
		if(fc) gdecl.push('vec4 fGetColor(int,vec3);vec4 fGetPixel(int,ivec3,int);float dGetValue(int,vec3);float dGetPixel(int,ivec3,int);')
		if(ic) gdecl.push('uvec4 uGetColor(int,vec3);uvec4 uGetPixel(int,ivec3,int);ivec4 iGetColor(int,vec3);ivec4 iGetPixel(int,ivec3,int);')
		// textureSize() of a slot, as in the WebGL2 backend
		if(fc+ic) gdecl.push('ivec3 textureSize(int,int);'), gfns['textureSize(int, int)'] = 'getSize'
		for(const k in defs) if(/^(v?param|uni)\d+$/.test(k)) gvars[k] = defs[k]
		Object.assign(gvars, {pos: defs.pos, depth: defs.depth, gl_FragDepth: 'GL_D', gl_FrontFacing: 'GL_FF', gl_PointCoord: 'vec2f(.5)',
			// gl_FragCoord counts from the bottom of the target
			gl_FragCoord: 'vec4f(GL_I.GL_p.x, select(GL_VP.y.y-GL_I.GL_p.y, GL_I.GL_p.y, GL_VP.y.x > 0.), GL_I.GL_p.zw)'})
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
	const fin = ff ? ', @builtin(front_facing) GL_ff: bool' : ''
	const fbegin = `GL_I = GL_in;${ff ? 'GL_FF = GL_ff;' : ''}${usesDepth ? 'GL_D = GL_in.GL_p.z;' : ''} ${mainFn}();`
	const fo = otypes.map((u, k) => `@location(${k}) c${k}: vec4${u?'u':'f'}, `).join(''), fd = '@builtin(frag_depth) d: f32, '
	const entry = (name, fields, d) => fields ? `struct ${name}_O{${fields}}
@fragment fn ${name}(GL_in: GL_VO${fin}) -> ${name}_O{ ${fbegin} var GL_o: ${name}_O;${otypes.map((_, k) => `GL_o.c${k}=color${k};`).join('')}${d ? `GL_o.d=${d};` : ''} return GL_o; }\n`
		: `@fragment fn ${name}(GL_in: GL_VO${fin}){ ${fbegin} }\n`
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
$.Shader.UINT = $.Shader({wgsl: `fn main(){ color = param0; }`}, { params: $.UVEC4, outputs: $.UINT })
$.Shader.BLACK = $.Shader({wgsl: `fn main(){ color = vec4f(0., 0., 0., 1.); }`})
$.Shader.SIMPLE = $.Shader({wgsl: `fn main(){ color = param0; }`}, { params: [$.VEC4] })
$.Shader.DEFAULT = $.Shader({wgsl: `fn main(){ color = param0(pos)*param1; }`}, { params: [$.COLOR, $.VEC4], defaults: [void 0, $.vec4.one] })
$.Shader.COLOR_3D_XZ = $.Shader({wgsl: `fn main(){ color = param0(pos.xz); }`}, { params: [$.COLOR], vertex: $.Geometry3D.Vertex.DEFAULT })
$.Shader.SHADED_3D = $.Shader({wgsl: `fn main(){ let c = param0(pos.xz); color = vec4f(c.rgb*(1.+dot(normalize(cross(dpdx(pos), dpdy(pos)*yDir)), param1)), c.a); }`}, { params: [$.COLOR, $.VEC3], defaults: [void 0, $.vec3(-.15,-.3,0)], vertex: $.Geometry3D.Vertex.DEFAULT })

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
Object.assign($.Gamma, {
	bitmapOpts: imageBitmapOpts,
	STENCIL: 1, ALPHA_CHANNEL: 2, AUTO_CLEAR_BUFFER: 8, MSAA: 16
})})()

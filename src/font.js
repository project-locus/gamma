/// <reference path="../docs/gamma.d.ts" />
/** @param $ {GammaInstance} */
Gamma.font = $ => {
	const vec4one = $.vec4.one, vec2l = {x:0,y:1}, dfgeo = $.Geometry2D.SQUARE
	const msdfShader = $.Shader.MSDF = $.Shader("void main(){vec3 c=param0(pos).rgb;color=param2*clamp(param1.y*(max(min(c.r,c.g),min(max(c.r,c.g),c.b))-.5+param1.x)+.5,0.,1.);}", {params: [$.COLOR, $.VEC2, $.VEC4], defaults: [null, {x:0,y:1}, vec4one]})
	msdfShader.sdf = true
$.Shader.sdf = (src, o={}) => {
	let pr = 'float field(vec2 uv){vec3 c=param0(uv).rgb;return max(min(c.r, c.g), min(max(c.r, c.g), c.b));}\nfloat field_soft(vec2 uv){return param0(uv).a;}\n#define scale param1\n'
	if(!Array.isArray(o.params)) o.params = typeof o.params == 'number' ? [o.params] : []
	if(!Array.isArray(o.defaults)) o.defaults = o.defaults === undefined ? [] : [o.defaults]
	for(let i = 0; i < o.params.length; i++)
		pr += `#define value${i} param${i+2}\n`
	o.params.unshift($.COLOR, $.VEC2); o.defaults.unshift(undefined, {x:0,y:1})
	const sh = $.Shader(pr+src, o)
	sh.sdf = true
	return sh
}
	const BreakToken = $.BreakToken = (regex, type = 0, sep = '', next = undefined) => {
		if(regex instanceof RegExp){
			let f = regex.flags, g = f.indexOf('g')
			if(g>-1) f=f.slice(0,g)+f.slice(g+1)
			if(!f.includes('y')) f += 'y'
			if(f != regex.flags) regex = new RegExp(regex.source, f)
		}else{
			let src = '['
			for(const ch of regex+''){
				const c = ch.codePointAt()
				// Escape -, ^, ], \
				src += (c>=92&&c<=94)||c==45?'\\'+ch:ch
			}
			regex = new RegExp(src+']','y')
		}
		regex.type = type
		regex.sep = sep
		regex.next = next
		regex.sepW = regex.sepA = regex.sepS = 0
		regex.sepL = null
		return regex
	}
	// Types, these describe what happens when text overflows on that token
	// If token takes up 50% or more of the current line, break it up. Otherwise, put it all on the new line
	BreakToken.NORMAL = 0
	// Token cannot be broken up. Always put it on a new line
	BreakToken.NEVER_BREAK = 1
	// Token should always be broken up wherever appropriate
	BreakToken.ALWAYS_BREAK = 2
	// Token should overflow the line and not ever create a new line
	BreakToken.OVERFLOW = 3
	// Token is not rendered at all
	BreakToken.VANISH = 4
	// Overflowing characters are not rendered
	BreakToken.TRUNCATE = 5
	// Token is squished (scaled X) to prevent overflow
	BreakToken.SQUISH = 6
	// Token is squished by up to 50%, beyond which it will be split instead. Provided as a more sane alternative to SQUISH
	BreakToken.SQUISH_BREAK = 7

	// Flags, these always have an effect, even when the token doesn't overflow a line
	// Always wrap after this token, even if not overflowing
	BreakToken.WRAP_AFTER = 8
	// Always wrap before this token, even if not overflowing
	BreakToken.WRAP_BEFORE = 16
	// Token is never rendered
	BreakToken.INVISIBLE = 32

	const defaultSet = [BreakToken(/\r\n?|\n/y, BreakToken.WRAP_AFTER | BreakToken.INVISIBLE, ''), BreakToken(/[$£"+]?[\w'\xA0\-]+[,.!?:;"^%€*]?/yi, BreakToken.NORMAL, '-'), BreakToken(/[ \t]+/y, BreakToken.VANISH)]
	const defaultToken = BreakToken(/[^]/y, BreakToken.ALWAYS_BREAK)
	const V = {x: 0, y: 0}, O = {n: {0: null}, off:0,spr:-1,0:null,1:V}, DEFAULT_PASSES = [0,0,0,O]
	// Advance. Shader. Scale. Y offset. Stretch. Skew. Letter spacing. Curve
	const ADV = 1, SH = 2, GEO = 3, SC = 4, YO = 5, ST = 6, SK = 7, LSB = 8, ARC = 9
	const getSepW = (t, cmap, arc, lsb = 0) => {
		t.sepL = cmap; t.sepA = arc; t.sepS = lsb
		if(!cmap) return t.sepW = 0
		let last = -1, w = 0
		const ar1 = 1/arc
		for(const ch of t.sep){
			const c = ch.codePointAt()
			const g = cmap.get(~c) ?? cmap._default
			const cw = g.width + lsb + (cmap.get(c+last*16777216) ?? 0)
			w += arc ? asin(cw*arc)*ar1||cw : cw
		}
		cmap.then?.(() => t.sepL==cmap&&(t.sepL=null,t.sepW=0))
		return t.sepW = w
	}
	class itxtstream extends Array{
		#_f=null;#_sh=msdfShader;#_geo=dfgeo;#_sc=1;#_yo=0;#_st=1;#_sk=0;#_lsb=0;#_arc=0
		#_v=DEFAULT_PASSES;#len=0;#w=NaN;#l=null;#_m=true;#wt=0;#th=null
		#done(){
			this.#w = NaN
			if(--this.#wt) return
			const f = this.#th
			if(f) for(let i = 0; i < f.length; i += 2) try{ f[i](f[i+1]) }catch(e){ Promise.reject(e) }
		}
		static public = class txtstream{
			constructor(q){ this.#q = q }
			sub(){const s=new txtstream(this.#q);s.#f=this.#f;s.#sh=this.#sh;s.#geo=this.#geo;s.#sc=this.#sc;s.#st=this.#st;s.#sk=this.#sk;s.#lsb=this.#lsb;s.#arc=this.#arc;s.#v=this.#v;s.#m=this.#m;return s}
			reset(f=null){this.#f=typeof f=='object'?f:null;this.#sh=msdfShader;this.#geo=dfgeo;this.#sc=1;this.#st=1;this.#sk=0;this.#lsb=0;this.#arc=0;this.#v=DEFAULT_PASSES;this.#m=true;this.#q.#l==this&&(this.#q.#l=null)}
			#q; #f = null; #m = true
			get font(){return this.#f}
			set font(a){if(typeof a=='object')this.#f=a;this.#q.#l==this&&(this.#q.#l=null)}
			#sh = msdfShader
			get shader(){return this.#sh}
			set shader(a){if(typeof a=='function')this.#sh=a;this.#q.#l==this&&(this.#q.#l=null)}
			#geo = dfgeo
			get geometry(){return this.#geo}
			set geometry(a){this.#geo=a;this.#q.#l==this&&(this.#q.#l=null)}
			#sc = 1
			get scale(){return this.#sc}
			set scale(a){this.#sc=+a;this.#q.#l==this&&(this.#q.#l=null)}
			scaleBy(a = 1, adv = true, yo = true){
				if(a==1) return
				const q = this.#q, len = q.length
				let idx = 0, o = 0
				while(idx < len){
					const s = q[idx++]
					if(typeof s == 'number'){
						if(s == SC || (s == YO && yo)){
							if(!o) o = 1
							q[idx] *= a
						}else if(s == ADV && adv) q[idx] *= a
						idx++
					}else if(typeof s == 'string' || typeof s == 'function') if(!o) o = 2
				}
				if(o != 1) q.unshift(SC, a)
				q.#_sc *= a; if(yo) q.#_yo *= a
				q.#w=NaN; q.#l = null
			}
			#yo = 0
			get yOffset(){return this.#yo}
			set yOffset(a){this.#yo=+a;this.#q.#l==this&&(this.#q.#l=null)}
			offsetBy(a = 0, scaleIrrespective = false){
				if(!a) return
				const q = this.#q, len = q.length
				let idx = 0, o = 0, rsc = 1, dirty = false, yo = 0
				while(idx < len){
					const s = q[idx++]
					if(typeof s == 'number'){
						if(s == YO){
							if(!o) o = 1
							yo = q[idx]; q[idx] = yo + a*rsc
							dirty = false
						}else if(scaleIrrespective && s == SC) rsc = 1/q[idx], dirty = true
						idx++
					}else if(typeof s == 'string' || typeof s == 'function'){
						if(dirty){
							q.push(null,null)
							for(let i=q.length-3;i>=idx;i--) q[i+2] = q[i]
							q[idx++] = YO
							q[idx++] = yo + a*rsc
						}
						if(!o) o = 2
					}
				}
				if(o != 1) q.unshift(YO, a)
				q.#_yo += a; q.#l = null
			}
			#st = 1
			get stretch(){return this.#st}
			set stretch(a){this.#st=+a;this.#q.#l==this&&(this.#q.#l=null)}
			stretchBy(a = 1, adv = true, sk = false){
				if(a==1) return
				const q = this.#q, len = q.length
				let idx = 0, o = 0
				while(idx < len){
					const s = q[idx++]
					if(typeof s == 'number'){
						if(s == ST || (s == SK && sk)){
							if(!o) o = 1
							q[idx] *= a
						}else if(s == ADV && adv) q[idx] *= a
						idx++
					}else if(typeof s == 'string' || typeof s == 'function') if(!o) o = 2
				}
				if(o != 1) sk ? q.unshift(SK, a, ST, a) : q.unshift(ST, a)
				q.#_st *= a; if(sk) q.#_sk *= a
				q.#w=NaN; q.#l = null
			}
			get letterWidth(){return this.#sc*this.stretch}
			set letterWidth(a){this.stretch=a/this.#sc}
			#sk = 0
			get skew(){return this.#sk}
			set skew(a){this.#sk=+a;this.#q.#l==this&&(this.#q.#l=null)}
			skewBy(a = 0){
				if(!a) return
				const q = this.#q, len = q.length
				let idx = 0, o = 0
				while(idx < len){
					const s = q[idx++]
					if(typeof s == 'number'){
						if(s == SK){
							if(!o) o = 1
							q[idx] += a
						}
						idx++
					}else if(typeof s == 'string' || typeof s == 'function') if(!o) o = 2
				}
				if(o != 1) q.unshift(SK, a)
				q.#_sk += a; q.#l = null
			}
			#lsb = 0
			get letterSpacing(){return this.#lsb}
			set letterSpacing(a){this.#lsb=+a;this.#q.#l==this&&(this.#q.#l=null)}
			spaceBy(a = 0){
				if(!a) return
				const q = this.#q, len = q.length
				let idx = 0, o = 0
				while(idx < len){
					const s = q[idx++]
					if(typeof s == 'number'){
						if(s == LSB){
							if(!o) o = 1
							q[idx] += a
						}
						idx++
					}else if(typeof s == 'string' || typeof s == 'function') if(!o) o = 2
				}
				if(o != 1) q.unshift(LSB, a)
				q.#_lsb += a
				q.#w=NaN; q.#l = null
			}
			#arc = 0
			get curve(){return this.#arc}
			set curve(a){this.#arc=+a;this.#q.#l==this&&(this.#q.#l=null)}
			curveBy(a = 0){
				if(!a) return
				const q = this.#q, len = q.length
				let idx = 0, o = 0
				while(idx < len){
					const s = q[idx++]
					if(typeof s == 'number'){
						if(s == ARC){
							if(!o) o = 1
							q[idx] += a
						}else if(s == ADV && !o) o = 2
						idx++
					}else if(typeof s == 'string' || typeof s == 'function') if(!o) o = 2
				}
				if(o != 1) q.unshift(ARC, a)
				q.#_arc += a
				q.#w=NaN; q.#l = null
			}
			#v = DEFAULT_PASSES
			setTextPass(ord, a, x=0, y=0, off=0, spr=-0.5){
				const o = {n: {0: null}, off, spr: .5/spr, 0: null, 1: V}
				if(a) for(let i=0;i<a.length;i++) o[i+2] = o.n[i+1] = a[i]
				const v = this.#v, v2 = this.#v = []
				let i = 0
				for(; i < v.length; i += 4) if(v[i] < ord){
					v2.push(v[i],v[i+1],v[i+2],v[i+3])
				}else{ if(v[i]==ord) i+=4; break }
				v2.push(ord, +x, +y, o)
				while(i < v.length) v2.push(v[i], v[i+1], v[i+2], v[i+3]), i += 4
				this.#q.#l = null
			}
			setLinePass(ord, a, y0=0, h=1){
				const o = {0: vec4one, 1: vec2l}
				for(let i=0;i<a.length;i++) o[i+2] = a[i]
				const v = this.#v, v2 = this.#v = []
				let i = 0
				for(; i < v.length; i += 4) if(v[i] < ord){
					v2.push(v[i],v[i+1],v[i+2],v[i+3])
				}else{ if(v[i]==ord) i+=4; break }
				v2.push(ord, o, +y0, +h)
				while(i < v.length) v2.push(v[i], v[i+1], v[i+2], v[i+3]), i += 4
				this.#q.#l = null
			}
			unsetPass(ord){
				const v = this.#v, v2 = this.#v = []
				let i = 0
				for(; i < v.length; i += 4) if(v[i] < ord){
					v2.push(v[i],v[i+1],v[i+2],v[i+3])
				}else{ if(v[i]==ord) i+=4; break }
				while(i < v.length) v2.push(v[i], v[i+1], v[i+2], v[i+3]), i += 4
				this.#q.#l = null
			}

			insertTextPass(ord, a, x=0, y=0, off=0, spr=-.5){
				const o = {n: {0: null}, off, spr: .5/spr, 0:null,1: V}
				if(a) for(let i=0;i<a.length;i++) o[i+2] = o.n[i+1] = a[i]
				const q = this.#q, len = q.length
				let idx = 0, p = 0
				while(idx < len){
					let s = q[idx++]
					if(typeof s == 'number' && s>0) idx++
					else if(typeof s == 'string' || typeof s == 'function'){ if(!p) p = 2 }
					else if(Array.isArray(s)){
						if(!p) p = 1
						const s2 = q[idx-1] = []
						let i = 0
						for(; i < s.length; i += 4) if(s[i] < ord){
							s2.push(s[i],s[i+1],s[i+2],s[i+3])
						}else{ if(s[i]==ord) i+=4; break }
						s2.push(ord, +x, +y, o)
						while(i < s.length) s2.push(s[i], s[i+1], s[i+2], s[i+3]), i += 4
					}
				}
				if(p != 1) q.unshift(ord>0?[0,0,0,O,ord,x,y,o]:ord<0?[ord,x,y,o,0,0,0,O]:[ord,x,y,o])
				q.#l = null
			}
			insertLinePass(ord, a, y0=0, h=1){
				const o = {0: vec4one, 1: vec2l}
				for(let i=0;i<a.length;i++) o[i+2] = a[i]
				const q = this.#q, len = q.length
				let idx = 0, p = 0
				while(idx < len){
					let s = q[idx++]
					if(typeof s == 'number' && s>0) idx++
					else if(typeof s == 'string' || typeof s == 'function'){ if(!p) p = 2 }
					else if(Array.isArray(s)){
						if(!p) p = 1
						const s2 = q[idx-1] = []
						let i = 0
						for(; i < s.length; i += 4) if(s[i] < ord){
							s2.push(s[i],s[i+1],s[i+2],s[i+3])
						}else{ if(s[i]==ord) i+=4; break }
						s2.push(ord, o, y0, h)
						while(i < s.length) s2.push(s[i], s[i+1], s[i+2], s[i+3]), i += 4
					}
				}
				if(p != 1) q.unshift(ord>0?[0,0,0,O,ord,o,y0,h]:ord<0?[ord,o,y0,h,0,0,0,O]:[ord,o,y0,h])
				q.#l = null
			}
			removePass(ord){
				const q = this.#q, len = q.length
				let idx = 0
				w: while(idx < len){
					let s = q[idx++]
					if(typeof s == 'number' && s>0) idx++
					else if(Array.isArray(s)){
						let i = 0
						for(; i < s.length; i += 4) if(s[i] > ord) continue w
						else if(s[i]==ord){
							i += 4
							while(i < s.length)
								s[i-4]=s[i],s[i-3]=s[i+1],s[i-2]=s[i+2],s[i-1]=s[i+3], i += 4
							s.length -= 4
							break
						}
					}
				}
			}
			#then(cb){
				const f = this.#q.#th
				if(!f) this.#q.#th = [cb, this]
				else f.push(cb, this)
			}
			get ready(){ return !this.#q.#wt }
			get then(){ return this.#q.#wt?this.#then:undefined }
			get index(){ return this.#m }
			set index(a){ this.#m = !!a; this.#q.#l==this&&(this.#q.#l=null) }
			advance(gap = 0){
				const q = this.#q
				if(q.#l!=this) this.#setv(q)
				q.push(ADV, +gap); q.#w=NaN
			}
			#setv(q){
				if(this.#f!=q.#_f){
					q.push(q.#_f=this.#f)
					if(this.#f&&!this.#f.ready) q.#wt++, this.#f.then(q.#done.bind(q))
				}
				if(this.#sh!=q.#_sh)q.push(SH,q.#_sh=this.#sh)
				if(this.#geo!=q.#_geo)q.push(GEO,q.#_geo=this.#geo)
				if(this.#sc!=q.#_sc)q.push(SC,q.#_sc=this.#sc)
				if(this.#yo!=q.#_yo)q.push(YO,q.#_yo=this.#yo)
				if(this.#st!=q.#_st)q.push(ST,q.#_st=this.#st)
				if(this.#sk!=q.#_sk)q.push(SK,q.#_sk=this.#sk)
				if(this.#lsb!=q.#_lsb)q.push(LSB,q.#_lsb=this.#lsb)
				if(this.#arc!=q.#_arc)q.push(ARC,q.#_arc=this.#arc)
				if(this.#v!=q.#_v)q.push(this.#v),q.#_v=this.#v
				if(this.#m!=q.#_m)q.push(this.#m),q.#_m=this.#m
				q.#l=this
			}
			copy(){
				const q = this.#q, q2 = q.slice()
				const s = q2.#l = this.sub(); s.#q = q2
				q2.#_f = q.#_f
				q2.#_sh = q.#_sh
				q2.#_sc = q.#_sc
				q2.#_yo = q.#_yo
				q2.#_st = q.#_st
				q2.#_sk = q.#_sk
				q2.#_lsb = q.#_lsb
				q2.#_arc = q.#_arc
				q2.#_v = q.#_v
				q2.#_m = q.#_m
				q2.#len = q.#len
				q2.#w = q.#w
				return s
			}
			slice(i=0, j=Infinity){
				const q = this.#q, q2 = new itxtstream()
				if(i<0) (i+=q.#len)<0&&(i=0)
				if(j<0) (j+=q.#len)<0&&(j=0)
				const st = new txtstream(q2)
				let idx = 0
				if(j<=0){
					w: while(idx < q.length){
						const s = q[idx++]
						if(typeof s=='number'){
							const v = q[idx++]
							switch(s){
								case ADV: idx -= 2; break w
								case SH: st.#sh = v; break
								case GEO: st.#geo = v; break
								case SC: st.#sc = v; break
								case YO: st.#yo = v; break
								case ST: st.#st = v; break
								case SK: st.#sk = v; break
								case LSB: st.#lsb = v; break
								case ARC: st.#arc = v; break
							}
						}else if(typeof s == 'string' || typeof s == 'function') break
						else if(!Array.isArray(s)) st.#f = s
						else if(typeof s == 'boolean') st.#m = s
						else st.#v = s
					}
					st.#setv(q2)
					return st
				}
				j = j>=i ? j-i : 0
				let str = ''
				while(i > 0 && idx < q.length){
					const s = q[idx++]
					if(typeof s=='number'){
						const v = q[idx++]
						switch(s){
							case SH: st.#sh = v; break
							case GEO: st.#geo = v; break
							case SC: st.#sc = v; break
							case YO: st.#yo = v; break
							case ST: st.#st = v; break
							case SK: st.#sk = v; break
							case LSB: st.#lsb = v; break
							case ARC: st.#arc = v; break
						}
					}else if(typeof s == 'string'){
						if(!q2.#_m) continue
						i -= s.length
						if(i<0){
							str = s.slice(i,(j+=i)+s.length)
							break
						}
					}else if(Array.isArray(s)) st.#v = s
					else if(typeof s == 'object') st.#f = s
					else if(typeof s == 'boolean') st.#m = s
				}
				st.#setv(q2)
				if(str) q2.push(str), q2.#len += str.length
				while(j > 0 && idx < q.length){
					const s = q[idx++]
					q2.push(s)
					if(typeof s=='number'){
						const v = q[idx++]
						q2.push(v)
						switch(s){
							case SH: st.#sh = v; break
							case GEO: st.#geo = v; break
							case SC: st.#sc = v; break
							case YO: st.#yo = v; break
							case ST: st.#st = v; break
							case SK: st.#sk = v; break
							case LSB: st.#lsb = v; break
							case ARC: st.#arc = v; break
						}
					}else if(typeof s == 'string'){
						if(!q2.#_m) continue
						j -= s.length; q2.#len += s.length
						if(j < 0) q2[q2.length-1] = s.slice(0, j), q2.#len += s.length+j
						else q2.#len += s.length
					}else if(Array.isArray(s)) st.#v = s
					else if(typeof s == 'object') st.#f = s
					else if(typeof s == 'boolean') st.#m = s
				}
				return st
			}
			trim(i=Infinity){
				const q = this.#q
				if(i<0) (i+=q.#len)<0&&(i=0)
				if(i>q.#len) return
				let idx = 0
				q.#_f = null; q.#_sh = msdfShader; q.#_sc = 1; q.#_st = 1; q.#_yo = 0
				q.#_sk = 0; q.#_lsb = 0; q.#_m = true; q.#_arc = 0; q.#_v = DEFAULT_PASSES
				if(!(q.#len = i < 0 ? 0 : i)){
					w: while(idx < q.length){
						const s = q[idx++]
						if(typeof s=='number'){
							const v = q[idx++]
							switch(s){
								case ADV: idx -= 2; break w
								case SH: q.#_sh = v; break
								case GEO: q.#_geo = v; break
								case SC: q.#_sc = v; break
								case YO: q.#_yo = v; break
								case ST: q.#_st = v; break
								case SK: q.#_sk = v; break
								case LSB: q.#_lsb = v; break
								case ARC: q.#_arc = v; break
							}
						}else if(typeof s == 'string' || typeof s == 'function'){ idx--; break }
						else if(Array.isArray(s)) q.#_v = s
						else if(typeof s == 'boolean') q.#_m = s
						else q.#_f = s
					}
				}else while(i > 0 && idx < q.length){
					const s = q[idx++]
					if(typeof s=='number'){
						const v = q[idx++]
						switch(s){
							case SH: q.#_sh = v; break
							case GEO: q.#_geo = v; break
							case SC: q.#_sc = v; break
							case YO: q.#_yo = v; break
							case ST: q.#_st = v; break
							case SK: q.#_sk = v; break
							case LSB: q.#_lsb = v; break
							case ARC: q.#_arc = v; break
						}
					}else if(typeof s == 'string'){
						if(!q.#_m) continue
						i -= s.length
						if(i<0){ q[idx-1] = s.slice(0, i); break }
					}else if(Array.isArray(s)) q.#_v = s
					else if(typeof s == 'object') q.#_f = s
					else if(typeof s == 'boolean') q.#_m = s
				}
				this.#f = q.#_f
				this.#sh = q.#_sh
				this.#geo = q.#_geo
				this.#sc = q.#_sc
				this.#yo = q.#_yo
				this.#st = q.#_st
				this.#sk = q.#_sk
				this.#lsb = q.#_lsb
				this.#arc = q.#_arc
				this.#v = q.#_v
				q.length = idx
				q.#w=NaN
			}
			concat(st){
				const q = this.#q, q2 = st.#q
				q.#len += q2.#len
				let idx = 0
				this.#f = null; this.#sh = msdfShader; this.#geo = dfgeo; this.#sc = 1; this.#yo = 0; this.#st = 1
				this.#sk = 0; this.#lsb = 0; this.#arc = 0; this.#v = DEFAULT_PASSES
				// If concat to ourselves, don't loop infinitely
				const q2l = q2.length
				w: while(idx < q2l){
					const s = q2[idx++]
					if(typeof s=='number'){
						const v = q2[idx++]
						switch(s){
							case ADV: idx -= 2; break w
							case SH: this.#sh = v; break
							case GEO: this.#geo = v; break
							case SC: this.#sc = v; break
							case YO: this.#yo = v; break
							case ST: this.#st = v; break
							case SK: this.#sk = v; break
							case LSB: this.#lsb = v; break
							case ARC: this.#arc = v; break
						}
					}else if(typeof s == 'string' || typeof s == 'function'){ idx--; break }
					else if(Array.isArray(s)) this.#v = s
					else if(typeof s == 'boolean') this.#m = s
					else this.#f = s
				}
				this.#setv(q)
				while(idx < q2l){
					const s = q2[idx++]
					q.push(s)
					if(typeof s=='number'){
						const v = q2[idx++]
						q.push(v)
						switch(s){
							case SH: this.#sh = v; break
							case GEO: this.#geo = v; break
							case SC: this.#sc = v; break
							case YO: this.#yo = v; break
							case ST: this.#st = v; break
							case SK: this.#sk = v; break
							case LSB: this.#lsb = v; break
							case ARC: this.#arc = v; break
						}
					}else if(typeof s == 'string'){
						if(q.#_m) q.#len += s.length
					}else if(Array.isArray(s)) this.#v = s
					else if(typeof s == 'boolean') this.#m = s
					else if(typeof s == 'object') this.#f = s
				}
				q.#w=NaN
			}
			get length(){return this.#q.#len}
			set length(a){this.trim(a)}
			get width(){
				const q = this.#q
				let w=q.#w
				if(w==w) return w
				w = 0
				let cmap = null
				let idx = 0
				let sc = 1, st = 1, lsb = 0, ar = 0, ar1 = 0
				let chw = 1
				let last = -1, lastCw = 1
				while(idx < q.length){
					let s = q[idx++]
					if(typeof s=='number'){
						const v = q[idx++]
						switch(s){
							case ADV: w += chw*v; last = -1; break
							case SC: chw = (sc = v) * st; last = -1; break
							case ST: chw = (st = v) * sc; last = -1; break
							case YO: case SK: last = -1; break // Suppress kerning across geometry change
							case LSB: lsb = v; break
							case ARC: ar1 = 1/v; ar = v; break
						}
					}else a: if(typeof s == 'string'){
						if(!cmap) break a
						let i = 0
						while(i < s.length){
							const c = s.codePointAt(i)
							i += 1+(c>65535)
							const g = cmap.get(~c) ?? cmap._default
							if(!g) continue
							const ker = (cmap.get(c+last*16777216) ?? 0) * min(chw, lastCw)
							last = c; lastCw = chw
							const cw = (g.width+lsb)*chw + ker
							w += ar ? asin(cw*ar)*ar1||cw : cw
							if(g.tex?.waiting) g.tex.load()
						}
					}else if(typeof s == 'object'){
						if(!s){ cmap = null; continue }
						if(Array.isArray(s)) continue
						cmap = s
						s.then?.(() => q.#w = NaN)
					}
				}
				return q.#w = w
			}
			add(str){
				const q=this.#q
				if(q.#l!=this) this.#setv(q)
				if(q.#_m) q.#len += (str+='').length
				q.push(str)
				q.#w=NaN
			}
			addCb(fn, w=NaN){
				if(typeof fn != 'function') return
				const q=this.#q
				if(q.#l!=this) this.#setv(q)
				w==w?q.push(fn,ADV,w):q.push(fn)
			}
			indexAt(x = 0, thr = .5){
				thr--
				const q = this.#q
				let cmap = null
				let idx = 0
				let sc = 1, st = 1, lsb = 0, mask = true, ar = 0, ar1 = 0
				let chw = 1
				let last = -1, lastCw = 1
				let i = 0, li = 0
				while(idx < q.length){
					let s = q[idx++]
					if(typeof s=='number'){
						const v = q[idx++]
						switch(s){
							case ADV: x -= chw*v; last = -1; break
							case SC: chw = (sc = v) * st; last = -1; break
							case ST: chw = (st = v) * sc; last = -1; break
							case YO: case SK: last = -1; break // Suppress kerning across geometry change
							case LSB: lsb = v; break
							case ARC: ar1 = 1/v; ar = v; break
						}
					}else if(typeof s == 'string'){
						if(cmap){
							let j = 0
							while(j < s.length){
								const c = s.codePointAt(j), l = 1+(c>65535)
								j += l
								const g = cmap.get(~c) ?? cmap._default
								if(!g){ if(mask) li = i += l; continue }
								const ker = (cmap.get(c+last*16777216) ?? 0) * min(chw, lastCw)
								last = c; lastCw = chw
								const w = (g.width+lsb)*chw + ker
								const fw = ar ? asin(w*ar)*ar1||w : w
								x -= fw
								if(!mask) continue
								if(x <= fw*thr) return li
								li = i += l
							}
						}else if(mask) i += s.length
					}else if(typeof s == 'object'){
						if(!s){ cmap = null; continue }
						if(Array.isArray(s)) continue
						cmap = s
					}else if(typeof s == 'boolean') mask = s
				}
				return li
			}
			draw(ctx){
				const q = this.#q
				let cmap = null
				let idx = 0
				let sc = 1, sc1 = 1, st = 1, lsb = 0, sk = 0, yo = 0, xo = 0, ar = 0
				ctx.shader = msdfShader
				ctx.geometry = dfgeo
				let vs = DEFAULT_PASSES, vlen = 3, font = null, dsc = 0, isSdf = true
				let last = -1, lastSt = 1
				let recalc = ctx.perspective
				let pxr0 = -2*ctx.pixelRatio(), pxr = 1, rf = 1, rf1 = 1
				let ea = 0
				w: while(idx < q.length){
					let s = q[idx++]
					if(typeof s=='number'){
						const v = q[idx++]
						switch(s){
							case ADV:
								if(ar){
									if(sk) ctx.skew(-sk,0)
									const r = .5/ar, d = v*ar*2
									ctx.rotate(ea)
									ctx.translate(sin(d)*r, (1-cos(d))*r)
									ctx.rotate(-d); ea = 0
									if(sk) ctx.skew(sk,0)
								}else ctx.translate(v, 0)
								last = -1
								continue w
							case SC:
								const a = v*sc1; sc1 = 1/v; ctx.scale(a); yo *= sc *= sc1; xo *= sc;
								lastSt *= a; ar *= a; sc = v
								if(font) pxr = pxr0*sc*font.rangeFactor
								last = -1
								continue w
							case YO: yo = v*sc1; xo = yo*sk; last = -1; continue w
							case SH: ctx.shader = v; isSdf = !!v.sdf; break
							case GEO: ctx.geometry = v; break
							case ST: st = v; last = -1; continue w
							case SK: ctx.skew(v-sk, 0); sk = v; xo = yo*v; last = -1; continue w
							case LSB: lsb = v*.5; continue w
							case ARC: ar = v*sc; continue w
							default: continue w
						}
					}else if(typeof s == 'string'){
						if(!cmap) continue
						let i = 0
						while(i < s.length){
							const c = s.codePointAt(i)
							i += 1+(c>65535)
							const g = cmap.get(~c) ?? cmap._default
							if(!g) continue
							if(recalc) pxr0 = -2*ctx.pixelRatio(), pxr = pxr0*sc*font.rangeFactor
							const ker = (cmap.get(c+last*16777216) ?? 0) * min(lastSt, st)
							last = c; lastSt = st
							const w = (g.width+lsb+lsb)*st + ker, xr = ker-xo
							if(ar){
								if(sk) ctx.skew(-sk,0)
								ctx.rotate(ea+(ea=-asin(w*ar)||0))
								if(sk) ctx.skew(sk,0)
							}
							for(let i = 0; i < vlen; i+=4){
								let x = vs[i+1], y = vs[i+2]+yo, v1 = vs[i+3]
								if(!isSdf) v1 = v1.n
								if(typeof x == 'object'){
									const ox = ar*w*(y+dsc)
									ctx.drawRectv(xr+ox,y+dsc,w-ox-ox,v1,x)
								}else if(g.tex){
									v1[0] = g.tex
									if(isSdf){
										V.x = v1.off*rf1
										const {spr} = v1
										V.y = (spr<0?pxr:rf)*spr
									}
									ctx.drawRectv((g.x+lsb)*st+x+xr,g.y+y,g.w*st,g.h,v1)
								}
							}
							ctx.translate(w, 0)
						}
						continue
					}else if(typeof s == 'function'){
						const c2 = ctx.sub()
						if(ea) c2.skew(-sk, 0), c2.rotate(ea), c2.skew(sk, 0)
						s(c2, font)
					}else if(typeof s == 'object'){
						if(!s){ cmap = null; continue }
						if(Array.isArray(s)){
							vlen = (vs = s).length
							recalc = false
							if(ctx.perspective) for(let i = 0; i < vlen; i+=4) if(typeof vs[i+3]=='object' && vs[i+3].spr<0){ recalc = true; break }
							continue
						}
						font = s; dsc = font.ascend-1; cmap = s
						pxr = pxr0*sc*(rf=font.rangeFactor); rf1 = 1/rf
					}
				}
				if(sk) ctx.skew(-sk,0)
				if(ea) ctx.rotate(ea)
				if(sc!=1) ctx.scale(sc1)
			}
			break(widths = Infinity, toks = defaultSet, offs = {scale: 1, letterSpacing: 0, curve: 0}){
				const q = this.#q
				let f = false, str = '', i = 0
				while(i < q.length){
					const s = q[i++]
					if(typeof s == 'number'){ i++; continue }
					if(typeof s == 'object' && !Array.isArray(s)) f = !!s
					else if(typeof s == 'string' && f) str += s
				}
				const lines = []
				let maxW = typeof widths=='number'?widths:typeof widths=='function'?widths(lines.length, offs):widths[min(lines.length,widths.length-1)]
				let q2 = new itxtstream()
				let s2 = q2.#l = new txtstream(q2)
				let idx = 0, l = ''; i = 0
				let cmap = null, chw = 1, lastCw = 1, last = -1, w = 0, tainted = false
				let nt = null, nj = -1
				while(i < str.length){
					let j = 0, t = defaultToken
					let _i0 = q2.length, _w = w, _sh = s2.#sh, _geo = s2.#geo, _sc = s2.#sc, _yo = s2.#yo, _st = s2.#st, _sk = s2.#sk, _lsb = s2.#lsb, _f = s2.#f, _arc = s2.#arc, _v = s2.#v, _m = q2.#_m, _len = q2.#len
					if(nj >= 0) t = nt, j = nj, nj = -1
					else a: for(;;){
						if(toks) for(t of toks){
							t.lastIndex = i
							if(!t.test(str)) continue
							// Match!
							const diff = t.lastIndex-i
							i += diff
							if(j) nj = diff, nt = t, t = defaultToken
							else j = diff
							break a
						}
						++j
						if(++i == str.length){ t = defaultToken; break }
					}
					toks = t.next ?? toks
					const ty = t.type
					if(ty&16){
						lines.push(s2)
						q2.#w = tainted ? NaN : w
						tainted = false
						s2 = s2.sub(); s2.#q = q2 = new itxtstream()
						maxW = typeof widths=='number'?widths:typeof widths=='function'?widths(lines.length, offs):widths[min(lines.length,widths.length-1)]
						_i0 = _w = w = _len = 0
						if(!_m) q2.push(q2.#_m = false)
						s2.#setv(q2)
					}
					const iOnly = (ty&32)!=0
					if(l){
						let s = l
						if(j<l.length) s = l.slice(0,j), l=l.slice(j),j=0
						else j -= l.length, l = ''
						iOnly&&q2.#_f&&q2.push(null)
						if(s) q2.push(s)
						if(q2.#_m) q2.#len += s.length
						iOnly&&q2.#_f&&q2.push(q2.#_f)
					}
					while(j > 0){
						const s = q[idx++]
						if(typeof s == 'number'){
							const v = q[idx++]
							q2.push(s, v)
							switch(s){
								case SH: s2.#sh = q2.#_sh = v; break
								case GEO: s2.#geo = q2.#_geo = v; break
								case SC: s2.#sc = q2.#_sc = v; break
								case YO: s2.#yo = q2.#_yo = v; break
								case ST: s2.#st = q2.#_st = v; break
								case SK: s2.#sk = q2.#_sk = v; break
								case LSB: s2.#lsb = q2.#_lsb = v; break
								case ARC: s2.#arc = q2.#_arc = v; break
							}
						}else if(typeof s == 'string'){
							if(!q2.#_f){ q2.push(s); q2.#_m&&(q2.#len += s.length); continue }
							j -= s.length
							let v = s
							if(j<0) v = s.slice(0,j), l = s.slice(j)
							else l = ''
							iOnly&&q2.push(null)
							q2.push(v); q2.#_m&&(q2.#len += v.length)
							iOnly&&q2.push(q2.#_f)
						}else if(typeof s == 'boolean') q2.push(q2.#_m = s)
						else{
							q2.push(s)
							if(Array.isArray(s)) q2.#_v = s2.#v = s
							else if(typeof s != 'function') q2.#_f = s2.#f = s
						}
					}
					while(1){
						let i0 = _i0, i1 = 0, _i1 = 0, sh = _sh, geo = _geo, sc = _sc, yo = _yo, st = _st, sk = _sk, lsb = _lsb, f = _f, v = _v, m = _m, len = _len, arc = _arc, ar1 = 1/arc, ptext = false
						let sepw = t.sepL == f && t.sepA == arc && t.sepS == lsb ? t.sepW : getSepW(t, f, arc, lsb)
						const canBreak = !ty ? _w*2 < maxW : (36>>ty&1)!=0
						const {scale = 1, letterSpacing = 0, curve = 0} = offs
						tainted ||= scale != 1 || letterSpacing != 0 || curve != 0
						let tarc = arc + curve, tlsb = lsb + letterSpacing
						if(curve) ar1 = 1/tarc
						while(i0 < q2.length){
							const s = q2[i0++]
							if(typeof s == 'number'){
								const s1 = q2[i0++]
								switch(s){
									case ADV:
										w += s1
										last = -1
										if(w > (maxW - (sepw - (cmap?.get(t.sep.codePointAt() + last*16777216)??0))*chw) || !canBreak) break
										_i0 = i0-2, _i1 = 0; ptext = true
										_w = w, _sh = sh, _geo = geo, _sc = sc, _yo = yo, _st = st, _sk = sk, _lsb = lsb, _f = f, _arc = arc, _v = v, _m = m, _len = len
										break
									case SH: sh = s1; break
									case GEO: geo = s1; break
									case SC: sc = s1; chw=s1*st*scale; break
									case YO: yo = s1; break
									case ST: st = s1; chw=s1*sc*scale; break
									case SK: sk = s1; break
									case LSB: lsb = s1; tlsb = s1 + letterSpacing; break
									case ARC: tarc = s1+curve; ar1 = 1/tarc; arc = s1; break
								}
							}else if(typeof s == 'string'){
								i1 = 0
								if(cmap){
									let i = 0
									while(i < s.length){
										const c = s.codePointAt(i), l = 1+(c>65535)
										i += l
										const g = cmap.get(~c) ?? cmap._default; i1 += l
										if(m) len += l
										if(!g) continue
										const ker = (cmap.get(c + last*16777216) ?? 0) * min(chw, lastCw)
										lastCw = chw; last = c
										const cw = (g.width+tlsb)*chw + ker
										w += tarc ? asin(cw*tarc)*ar1||cw : cw
										if(w <= (maxW - (sepw - (cmap.get(t.sep.codePointAt() + c*16777216)??0))*chw) && canBreak){
											ptext = true
											_i0 = i0-1, _i1 = i1
											_w = w, _sh = sh, _geo = geo, _sc = sc, _yo = yo, _st = st, _sk = sk, _lsb = lsb, _f = f, _arc = arc, _v = v, _m = m, _len = len
										}
									}
								}else if(m) len += s.length
							}else if(Array.isArray(s)) v = s
							else if(typeof s == 'boolean') m = s
							else if(typeof s == 'function') continue
							else if(f = s) cmap = s, sepw = t.sepL == s && t.sepA == arc && t.sepS == lsb ? t.sepW : getSepW(t, s, arc, lsb)
							else cmap = null, sepw = 0
						}
						if(!_w || w <= maxW || !_i0 || ty == 3) break
						// restore and split/break
						i0 = _i0, i1 = _i1, sh = _sh, geo = _geo, sc = _sc, yo = _yo, st = _st, sk = _sk, lsb = _lsb, f = _f, v = _v, m = _m, arc = _arc, len = _len
						if(ty == 6 || (ty == 7 && maxW-_w >= w-maxW)){
							// squish
							const squish = (maxW-_w)/(w-_w), q2l = q2.length
							q2.splice(i0, 0, ST, squish*st); i0 += 2
							while(i0 < q2l){
								const s = q2[i0++]
								if(typeof s != 'number') continue
								if(s == ST) q2[i0] *= squish
								i0++
							}
							q2.push(ST, st)
							break
						}
						w = _w
						const q3 = new itxtstream(), s3 = new txtstream(q3), q2l = q2.length
						s3.#sh = sh; s3.#geo = geo; s3.#sc = sc; s3.#yo = yo; s3.#st = st
						s3.#sk = sk; s3.#lsb = lsb; s3.#v = v
						s3.#arc = arc; s3.#m = m
						let idx = i0 += !!i1
						let f2 = f
						const appnd = ty != 4 && ty != 5
						if(i1){
							s3.#f = f2
							s3.#setv(q3)
							const s = q2[i0-1]
							q2[i0-1] = s.slice(0, i1)
							q3.push(s.slice(i1))
							if(!appnd) q3.push(s3.#f = q3.#_f = null)
							else f2 = null
						}else{
							w: while(idx < q2l){
								const s = q2[idx++]
								if(typeof s=='number'){
									const v = q2[idx++]
									switch(s){
										case ADV: if(appnd){ idx-=2; break w }else break
										case SH: s3.#sh = v; break
										case GEO: s3.#geo = v; break
										case SC: s3.#sc = v; break
										case YO: s3.#yo = v; break
										case ST: s3.#st = v; break
										case SK: s3.#sk = v; break
										case LSB: s3.#lsb = v; break
										case ARC: s3.#arc = v; break
									}
								}else if(typeof s == 'string' || typeof s == 'function'){ idx--; break }
								else if(typeof s == 'boolean') s3.#m = s
								else if(!Array.isArray(s)) f2 = s
								else s3.#v = s
							}
							s3.#setv(q3)
						}
						if(!appnd){
							while(idx < q2l){
								const s = q2[idx++]
								if(typeof s == 'number') q3.push(s, q2[idx++])
								else if(typeof s != 'object' || Array.isArray(s)) q3.push(s)
							}
						}else{
							if(f2) q3.push(s3.#f = q3.#_f = f2)
							while(idx < q2l) q3.push(q2[idx++])
						}
						q3.#len = q2.#len - len
						q2.#len = len
						q2.#w = tainted ? NaN : w
						tainted = false
						s3.#sh = q3.#_sh = s2.#sh; s3.#geo = q3.#_geo = s2.#geo
						s3.#sc = q3.#_sc = s2.#sc; s3.#yo = q3.#_yo = s2.#yo
						s3.#st = q3.#_st = s2.#st; s3.#sk = q3.#_sk = s2.#sk
						s3.#lsb = q3.#_lsb = s2.#lsb; s3.#arc = q3.#_arc = s2.#arc
						s3.#m = q3.#_m = s2.#m; s3.#v = q3.#_v = s2.#v
						q2.length = i0
						if(!appnd && f2) q3.push(s3.#f = q3.#_f = f2)
						if(ptext) q2.#_m&&q2.push(q2.#_m=false), q2.push(t.sep)
						lines.push(s2); s2=s3; q2=q3
						maxW = typeof widths=='number'?widths:typeof widths=='function'?widths(lines.length, offs):widths[min(lines.length,widths.length-1)]
						_i0 = _i1 = _w = w = _len = 0 // other props are correct
					}
					if(ty&8){
						lines.push(s2)
						q2.#w = tainted ? NaN : w
						tainted = false
						w = 0
						s2 = s2.sub(); s2.#q = q2 = new itxtstream()
						maxW = typeof widths=='number'?widths:typeof widths=='function'?widths(lines.length, offs):widths[min(lines.length,widths.length-1)]
						s2.#setv(q2)
					}
				}
				while(idx < q.length){
					const s = q[idx++]
					q2.push(s)
					if(typeof s == 'number'){
						const v = q[idx++]
						q2.push(v)
						switch(s){
							case SH: s2.#sh = q2.#_sh = v; break
							case GEO: s2.#geo = q2.#_geo = v; break
							case SC: s2.#sc = q2.#_sc = v; break
							case YO: s2.#yo = q2.#_yo = v; break
							case ST: s2.#st = q2.#_st = v; break
							case SK: s2.#sk = q2.#_sk = v; break
							case LSB: s2.#lsb = q2.#_lsb = v; break
							case ARC: s2.#arc = q2.#_arc = v; break
						}
					}else if(Array.isArray(s)) s2.#v = q2.#_v = s
					else if(typeof s == 'object') s2.#f = q2.#_f = s
					else if(typeof s == 'boolean') s2.#m = q2.#_m = s
				}
				q2.#w = tainted ? NaN : w
				lines.push(s2)
				return lines
			}
			toString(){
				let str = ''
				let m = true, i = 0
				const q = this.#q, l = q.length
				while(i < l){
					const s = q[i++]
					if(typeof s == 'number'){ i++; continue }
					if(typeof s == 'boolean') m = s
					else if(typeof s == 'string' && m) str += s
				}
				return str
			}
			clear(){
				const q = this.#q
				q.#_f=null;q.#_sh=msdfShader;q.#_geo=dfgeo;q.#_sc=1;q.#_yo=0;q.#_st=1;q.#_sk=0;q.#_lsb=0;q.#_arc=0
				q.#_v=DEFAULT_PASSES;q.#len=0;q.#w=NaN;q.#l=null;q.#_m=true
				q.length = 0
			}
			static ctor = (f = null) => {
				const q = new itxtstream()
				if(!f) return q.#l = new txtstream(q)
				const s = new txtstream(q)
				s.#f = f; return s
			}
		}
	}
	$.RichText = itxtstream.public.ctor
	const df = new Uint16Array(24)
	for(let i=0;i<24;i++)df[i]=-107372545<<i>>31
	const defaultChar = $.Texture(4, 6, 1, 0, $.Formats.RG).pasteData(df)
	class font extends Map{
		rangeFactor = 0; ascend = 0; #cb = []
		_default = {x:0.05,y:-0.0625,w:0.5,h:0.75,width:0.6,tex:defaultChar}
		get ready(){return !this.#cb}
		get then(){return this.#cb?this.#then:undefined}
		#then(cb,rj){this.#cb?.push(cb,rj)}
		mapGlyphs(cb, df = false){
			for(let {0:k,1:v} of this){
				if(k >= 0) continue
				if(typeof (v = cb(v,~k)) == 'object') v ? super.set(k,v) : super.delete(k)
			}
			if(df){
				const v = cb(this._default, -1)
				if(typeof v == 'object') this._default = v ?? {x:0.05,y:-0.0625,w:0.5,h:0.75,width:0.6,tex:defaultChar}
			}
		}
		done(){
			const cb = this.#cb; this.#cb = null
			if(cb) for(let i=0;i<cb.length;i+=2) cb[i]?.(this)
		}
		error(e){
			const cb = this.#cb; this.#cb = null
			if(cb) for(let i=1;i<cb.length;i+=2) cb[i]?.(e)
		}
		setChar(char = -1, width = 0, tex = null, x=0, y=0, w=0, h=0){
			if(typeof char == 'string') char = char.codePointAt()
			if(typeof width == 'object') ({x, y, w, h, width, tex} = width)
			if(char < 0){
				const d = this._default
				if(!tex && !width) d.x = d.y = d.w = d.h = d.width = 0, d.tex = null
				else d.x = +x, d.y = +y, d.w = +w, d.h = +h, d.width = +width, d.tex = tex
				return d
			}else{
				if(!tex && !width) return super.delete(~char), null
				else{
					const d = { x: +x, y: +y, w: +w, h: +h, width: +width, tex: tex }
					super.set(~char, d)
					return d
				}
			}
		}
		getChar(char = -1){
			if(typeof char == 'string') char = char.codePointAt()
			return this.get(~char) ?? null
		}
		getWidth(char = -1){
			if(typeof char == 'string') char = char.codePointAt()
			return (char < 0 ? this._default : (this.get(~char) ?? this._default)).width
		}
		setKerning(a, b, adv = 0){
			if(typeof a == 'string') a = a.codePointAt()
			if(typeof b == 'string') b = b.codePointAt()
			if(adv) super.set(a*16777216+b, adv)
			else super.delete(a*16777216+b)
		}
		getKerning(a, b){
			if(typeof a == 'string') a = a.codePointAt()
			if(typeof b == 'string') b = b.codePointAt()
			const k = this.get(a*16777216+b)
			return typeof k == 'number' ? k : 0
		}
		chlumsky(src, atlas = 'atlas.png', fixes = $.Font.defaultFixes){ if(src.endsWith('/')) src += 'index.json'; fetch(src).then(a => (src=a.url,a.json())).then(d => {
			const {atlas:{distanceRange,size,width,height},metrics:{ascender,descender},glyphs,kerning} = d
			const type = d.atlas.type.toLowerCase()
			this.rangeFactor = distanceRange/size
			const img = typeof atlas == 'string' ? $.Texture.from(new URL(atlas, src).href, $.ANISOTROPY | $.SMOOTH, type.endsWith('msdf') || type.endsWith('mtsdf') ? $.Formats.RGB : $.Formats.RG, 1) : atlas
			this.ascend = ascender/(ascender-descender)
			for(const {unicode1,unicode2,advance} of kerning) super.set(unicode2+unicode1*16777216, advance)
			for(const {unicode,advance,planeBounds:pb,atlasBounds:ab} of glyphs) super.set(~unicode, pb ? {
				x: +pb.left, y: +pb.bottom,
				w: (pb.right-pb.left), h: (pb.top-pb.bottom),
				width: advance, tex: img.sub(ab.left/width,ab.bottom/height,(ab.right-ab.left)/width,(ab.top-ab.bottom)/height)
			} : { x: 0, y: 0, w: 0, h: 0, width: advance, tex: null })
			fixes?.(this)
			img.ready ? this.done() : img.then(() => this.done())
		}, this.error.bind(this)); return this}
		bmfont(src, baselineOffset=0, fixes = $.Font.defaultFixes){ fetch(src).then(a => (src=a.url,a.json())).then(d => {
			const {chars,distanceField:df,pages,common:{base,lineHeight:sc,scaleW,scaleH},kernings} = d
			const s = 1/d.info.size
			this.rangeFactor = df.distanceRange/sc
			const b = this.ascend = base/sc
			const p = pages.map(a => $.Texture.from(new URL(a,src).href, $.ANISOTROPY | $.SMOOTH, df.fieldType.toLowerCase().endsWith('msdf') ? $.Formats.RGB : $.Formats.RG, 1))
			for(const {first,second,amount} of kernings) super.set(second+first*16777216, amount/s)
			for(const {id,x,y,width,height,xoffset,yoffset,xadvance,page} of chars) super.set(id, {
				x: xoffset*s, y: b-(yoffset-baselineOffset+height)*s,
				w: width*s, h: height*s,
				width: xadvance*s,
				tex: width&&height?p[page].sub(x/scaleW,1-(y+height)/scaleH,width/scaleW,height/scaleH):null
			})
			fixes?.(this)
			Promise.all(p).then(() => this.done())
		}, this.error.bind(this)); return this}
		draw(ctx, txt, v=[], off=0, spr=-0.5, lsb = 0, last = -1){
			if(this.#cb) return
			lsb *= .5
			off /= this.rangeFactor
			const isSdf = !!ctx.shader.sdf, recalc = spr<0&&ctx.perspective&&isSdf
			let aspr = spr = 1/spr
			if(!recalc) aspr *= (spr<0 ? -ctx.pixelRatio() : .5)*this.rangeFactor
			let i = 0
			while(i < txt.length){
				const c = txt.codePointAt(i)
				i += 1+(c>65535)
				const g = this.get(~c) ?? this._default
				if(!g) continue
				if(recalc) aspr = -ctx.pixelRatio()*this.rangeFactor*spr
				const ker = this.get(c+last*1114112) ?? 0; last = c
				const w = g.width + lsb + lsb + ker
				if(g.tex){
					if(isSdf) V.x = off, V.y = aspr, ctx.drawRect(g.x+lsb+ker,g.y,g.w,g.h,g.tex,V,...v)
					else ctx.drawRect(g.x+lsb+ker,g.y,g.w,g.h,g.tex,...v)
				}
				ctx.translate(w, 0)
			}
		}
		measure(txt, lsb = 0, last = -1){
			if(this.#cb) return 0
			let w = 0, i = 0
			while(i < txt.length){
				const c = txt.codePointAt(i)
				i += 1+(c>65535)
				const g = this.get(~c) ?? this._default
				if(!g) continue
				const ker = this.get(c+last*1114112) ?? 0; last = c
				w += g.width + lsb + ker
			}
			return w
		}
	}
	$.Font = () => new font()
	$.Font.bmfont = (a,b) => new font().bmfont(a,b)
	$.Font.chlumsky = (a,b) => new font().chlumsky(a,b)
	$.Font.defaultFixes = f => {
		const space = f.getChar(0x20) ?? f.setChar(0x20, 0.5)
		if(!f.has(0xA0)) f.setChar(0xA0, space)
		if(!f.has(0x09)) f.setChar(0x09, space.width*4)
	}
}
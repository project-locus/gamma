{
document.addEventListener('input', ({target}) => {
	if(target === document.activeElement) target._field?._setSelectionFrom(target)
}),
document.addEventListener('selectionchange', ({target}) => {
	if(target === document.activeElement) target._field?._setSelectionFrom(target)
})
Gamma.gui = $ => {
	if(!$.Font) throw 'Initialize Gamma.font before Gamma.gui'
	// Width/height are basically "recommended" dimensions. The parent follows the request and passes the values to .draw() if it wants to, but a parent may choose to resize the child and provide more (or less) space. A child should always respect the values passed to .draw() if it is able to. width==0 or height==0 are also used to mean no specific size is requested. If the parent does not have a reasonable "fallback" or "override" size to provide to the child, the child may end up with a zero size.
	$.GUIElement = class GUIElement{
		#w = NaN; #h = NaN; #drawDep = null
		_dimensions(){ return vec2.zero }
		get width(){ let w = this.#w; if(w!==w){ const d = this._dimensions(); w = this.#w = d.x; this.#h = d.y } return w }
		get height(){ let h = this.#h; if(h!==h){ const d = this._dimensions(); this.#w = d.x; h = this.#h = d.y } return h }
		invalidate = () => {
			this.#w = this.#h = NaN
			const hook = this.#drawDep
			if(!hook) return
			if(typeof hook == 'function') try{ hook() }catch(e){ Promise.reject(e) }
			else for(const f of hook) try{ f() }catch(e){ Promise.reject(e) }
		}
		addDependency(cb){ if(typeof cb !== 'function') return; const l = this.#drawDep; if(!l) this.#drawDep = cb; else if(typeof l == 'function') this.#drawDep = [l, cb]; else l.push(cb) }
		removeDependency(cb){
			const l = this.#drawDep
			if(!l) return
			if(typeof l == 'function'){
				if(l === cb) this.#drawDep = null
				return
			}
			let i = l.indexOf(cb)
			if(i < 0) return
			while(i<l.length) l[i] = l[++i]
			l.pop()
		}
	}
	class GUIElementManualValidate{
		#drawDep = null; _invalidated = false
		invalidate = () => {
			if(this._invalidated) return
			this._invalidated = true
			const hook = this.#drawDep
			if(!hook) return
			if(typeof hook == 'function') try{ hook() }catch(e){ Promise.reject(e) }
			else for(const f of hook) try{ f() }catch(e){ Promise.reject(e) }
		}
		addDependency(cb){ if(typeof cb !== 'function') return; const l = this.#drawDep; if(!l) this.#drawDep = cb; else if(typeof l == 'function') this.#drawDep = [l, cb]; else l.push(cb) }
		removeDependency(cb){
			const l = this.#drawDep
			if(!l) return
			if(typeof l == 'function'){
				if(l === cb) this.#drawDep = null
				return
			}
			let i = l.indexOf(cb)
			if(i < 0) return
			while(i<l.length) l[i] = l[++i]
			l.pop()
		}
	}
	const zdraw = function(ctx, ictx, w, h){
		this._invalidated = false
		let i = this.children.length
		for(const el of this.children) el.draw?.(--i ? ctx.sub() : ctx, ictx, w, h)
	}
	const list = (draw, layout) => {
		class list extends GUIElementManualValidate{
			#w = NaN; #h = NaN
			get width(){
				let w = this.#w
				if(w===w) return w
				w = 0
				for(const {width: w2} of this.children) if(w2 > w) w = w2
				return this.#w = w
			}
			get height(){
				let h = this.#h
				if(h===h) return h
				h = 0
				for(const {height: h2} of this.children) if(h2 > h) h = h2
				return this.#h = h
			}
			constructor(){ super(); this.addDependency(() => { this.#w = this.#h = NaN }) }
			children = []
			add(el){ this.children.push(el); el.addDependency(this.invalidate); return this }
			remove(n){
				const l = this.children
				if(typeof n == 'number'){
					n >>>= 0
					if(n >= l.length) return
					l[n].removeDependency(this.invalidate)
					while(n<l.length) l[n] = l[++n]
					l.pop()
				}else{
					if(this.children.remove(n) >= 0) n.removeDependency(this.invalidate)
				}
			}
		}
		list.prototype.draw = draw
		return () => new list()
	}
	class img extends GUIElement{
		constructor(tex){ super(); this.texture = tex }
		get width(){ return this.texture.width }
		get height(){ return this.texture.height }
		draw(ctx, _, w, h){ this.texture.then?.(this.invalidate); ctx.drawRect(0, 0, w, h, this.texture) }
	}
	class Text extends GUIElement{
		constructor(rt){ super(); this.text = rt }
		get width(){ return this.text.width }
		get height(){ return 1 }
		draw(ctx, ictx, w, h){ this.text.draw(ctx) }
	}
	$.canvas.style.setProperty('--__gamma__sarea__', 'env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)')
	$.getGUIDimensions = (s=16) => {
		s = 1/s
		const {0: t, 1: r, 2: b, 3: l} = getComputedStyle($.canvas).getPropertyValue('--__gamma__sarea__').split(' ')
		return { width: $.canvas.offsetWidth*s, height: $.canvas.offsetHeight*s, paddingLeft: parseFloat(l)*s, paddingRight: parseFloat(r)*s, paddingBottom: parseFloat(b)*s, paddingTop: parseFloat(t)*s }
	}
	class Box extends GUIElementManualValidate{
		constructor(el, pos, sz, f){ super(); this.child = el; this.child.addDependency(this.invalidate); this.pos = pos; this.size = sz; this.flags = f }
		width = 0; height = 0; flags = 0
		sized(w, h){ this.width = w; this.height = h; return this }
		replace(other){
			this.child.removeDependency(this.invalidate)
			void (this.child = other).addDependency(this.invalidate)
		}
		draw(ctx, ictx, w, h){
			this._invalidated = false
			if(!this.child.draw) return
			let {width, height} = this.child
			let {size, pos} = this, xs = 1, ys = 1
			if(typeof size == 'function') size = size(w/width, h/height)
			if(typeof size == 'number') xs = ys = size
			else if(typeof size == 'object') size && (xs = size.x, ys = size.y)
			const awidth = width*xs, aheight = height*ys
			const difw = w-awidth, difh = h-aheight
			if(typeof pos == 'function') pos = pos(difw, difh)
			let x = 0, y = 0
			if(typeof pos == 'object' && pos) ({x, y} = pos)
			else x = y = typeof pos == 'number' ? pos : .5
			if(this.flags&(1<<(awidth>w))) width = w/xs, x = 0
			if(this.flags&(4<<(aheight>h))) height = h/ys, y = 0
			if(x||y) ctx.translate(x*difw, y*difh)
			ctx.scale(xs, ys)
			this.child.draw(ctx, ictx, width, height)
		}
	}
	class Transform extends GUIElementManualValidate{
		constructor(el, tr, ax, ay){ super(); this.child = el; this.child.addDependency(this.invalidate); this.transform = tr; this.anchorX = ax; this.anchorY = ay }
		get width(){ return this.child.width }
		get height(){ return this.child.height }
		replace(other){
			this.child.removeDependency(this.invalidate)
			void (this.child = other).addDependency(this.invalidate)
		}
		draw(ctx, ictx, w, h){
			this._invalidated = false
			if(!this.child.draw) return
			ctx.translate(w*this.anchorX, h*this.anchorY)
			const {width, height} = this.child
			this.transform(ctx, w, h, width, height)
			ctx.translate(-width*this.anchorX, -height*this.anchorY)
			this.child.draw(ctx, ictx, width, height)
		}
	}
	class BoxFill extends GUIElement{
		constructor(tex, pos, sz, tint){ super(); this.texture = tex; this.pos = pos; this.size = sz; this.tint = tint }
		width = 0; height = 0
		draw(ctx, _, w, h){
			if(!this.texture) return void ctx.drawRect(0, 0, w, h, this.tint)
			if(!this.texture.ready) return void this.texture.then?.(this.invalidate)
			let {width, height} = this.texture
			let {size, pos} = this
			if(typeof size == 'function') size = size(w/width, h/height)
			if(typeof size == 'number') width *= size, height *= size
			else if(typeof size == 'object') size && (width *= size.x, height *= size.y)
			let difw = w-width, difh = h-height
			if(typeof pos == 'function') pos = pos(difw, difh)
			if(typeof pos == 'object') pos && (difw *= pos.x, difh *= pos.y)
			else{
				if(typeof pos != 'number') pos = 0.5
				difw *= pos, difh *= pos
			}
			const iw = 1/w, ih = 1/h
			ctx.drawRect(0, 0, w, h, this.texture.super(difw*iw, difh*ih, width*iw, height*ih), this.tint)
		}
	}
	class Target extends GUIElement{
		#click; #state = 0
		#stch = []
		get state(){ return this.#state }
		hitTest = null
		constructor(cb, cur, cur2){ super(); this.#click = cb ? [cb] : []; this.cursor = cur; this.activeCursor = cur2 }
		reset(){ this.#click.length = this.#stch.length = 0 }
		onClick(cb){ this.#click.push(cb); return this }
		onStateChange(cb){ this.#stch.push(cb); return this }
		setCursor(cur){ this.cursor = cur; return this }
		rounded(tl=0,tr=tl,bl=tr,br=tl){
			this.hitTest = (x,y,w,h) => {
				const left = x < w*.5, bottom = y < h*.5
				const r = left ? (bottom ? bl : tl) : (bottom ? br : tr)
				const dx = r - (left ? x : w-x), dy = r - (bottom ? y : h-y)
				return dx <= 0 || dy <= 0 || dx*dx+dy*dy <= r*r
			}
			return this
		}
		#ptrCapt = -1
		#onPointerUpdate(ctx, w, h, id, ptr){
			let p = null
			if(ptr){
				if(this.#ptrCapt >= 0 && id != this.#ptrCapt) return
				p = ctx.unproject(ptr)
				if(p.x >= 0 && p.x < w && p.y >= 0 && p.y < h && (this.hitTest?.(p.x, p.y, w, h)??true)){
					const cur = ptr.pressed ? this.activeCursor : this.cursor
					if(cur != null) ptr.setHint?.(cur)
					if(this.#ptrCapt == -1) this.#ptrCapt = id
					const pst = this.setState(1 + ptr.pressed, p.x, p.y, ptr)
					if(this.#state!=2 && pst==2) for(const r of this.#click) try{r(p.x, p.y, ptr, this)}catch(e){Promise.reject(e)}
					return null
				}
			}
			if(id == this.#ptrCapt){
				this.#ptrCapt = -1
				this.setState(0)
			}
		}
		setState(s, x=NaN, y=NaN, ptr=null){
			const pst = this.#state; this.#state = s
			for(const r of this.#stch) try{r(s, pst, x, y, ptr, this)}catch(e){Promise.reject(e)}
			return pst
		}
		draw(ctx, ictx, w, h){ ictx.onPointerUpdate(this.#onPointerUpdate.bind(this, ctx, w, h)) }
	}
	class Layer extends GUIElementManualValidate{
		width = 0; height = 0
		ictx = InputContext()
		constructor(c){ super(); this.child = c; this.child.addDependency(this.invalidate) }
		sized(w, h){ this.width = w; this.height = h; return this }
		#mouseHovering = false
		#a = NaN; #b = NaN; #c = NaN; #d = NaN; #e = NaN; #f = NaN; #g = NaN; #h = NaN; #i = NaN; #sw = NaN; #sh = NaN; #twh = 0
		#x0 = 0; #rw = -1; #y0 = 0; #rh = 0
		// The texture can be bigger than the visible area, which then only uses the bottom left corner
		// #pw, #ph: visible size in pixels, 0 if off screen
		// #lastUsed: last time more than half of the texture was needed, #lw, #lh: biggest size needed since then
		#pw = 0; #ph = 0; #lw = 0; #lh = 0; #lastUsed = 0
		shader = $.Shader.DEFAULT
		#values = [null]
		setValues(a){this.#values=[this.#values[0],...a]}
		options = 0; format = Formats.RGBA; mipmaps = 1; allowOversized = true
		#drw = Drawable(); #drw2 = null
		replace(other){
			this.child.removeDependency(this.invalidate)
			void (this.child = other).addDependency(this.invalidate)
		}
		tolerance = 0.25
		depthTolerance = 0.01
		lastRedraw = -1
		debug = null
		draw(ctx, ictx, sw, sh){
			let a, b, c, d, e, f, g, h, i, diff = true
			const {W: width, H: height} = ctx.t
			ctx.scale(sw, sh)
			// Tolerance of 1/4px
			const tol1 = +this.tolerance, tg = this.#g, th = this.#h
			a: if(ctx.perspective){
				const tol2 = tol1*(1-this.depthTolerance)
				void ({a, b, c, d, e, f, g, h, i} = ctx)
				if(tg !== tg) break a
				let i0 = i, i1 = this.#i; if(i0>i1) i0 = i1, i1 = i
				if(max(abs(g-tg)*width + abs(h-th)*height, max(i1, 1e-6)*tol2) > max(i0, 1e-6)*tol1) break a
				const gd = g+d, gd2 = tg+this.#d, he = h+e, he2 = th+this.#e, fi = i+f, fi2 = this.#i + this.#f
				if(fi>fi2) i0 = fi2, i1 = fi; else i0 = fi, i1 = fi2
				if(max(abs(gd-gd2)*width + abs(he-he2)*height, max(i1, 1e-6)*tol2) > max(i0, 1e-6)*tol1) break a
				i0 = fi+c, i1 = fi2+this.#c; if(i0>i1) i0 = i1, i1 = fi2+c
				if(max(abs(gd+a-(gd2+this.#a))*width + abs(he+b-(he2+this.#b))*height, max(i1, 1e-6)*tol2) > max(i0, 1e-6)*tol1) break a
				i0 = i+c, i1 = this.#i+this.#c; if(i0>i1) i0 = i1, i1 = i+c
				if(max(abs(g+a-(tg+this.#a))*width + abs(h+b-(th+this.#b))*height, max(i1, 1e-6)*tol2) > max(i0, 1e-6)*tol1) break a
				diff = false
			}else{
				void ({a, b, c: d, d: e, e: g, f: h} = ctx)
				c = 0, f = 0, i = 1
				if(tg !== tg) break a
				if(abs(g-tg)*width + abs(h-th)*height > tol1) break a
				if(abs(a-this.#a)*width + abs(b-this.#b)*height > tol1) break a
				if(abs(d-this.#d)*width + abs(e-this.#e)*height > tol1) break a
				diff = false
			}
			if(this.#twh != (width|height<<16)){ this.#twh = width|height<<16; diff = true }
			let tex = this.#values[0], stale = false
			if(tex){
				const area = tex.width*tex.height
				const lw = this.#lw = max(this.#lw, this.#pw), lh = this.#lh = max(this.#lh, this.#ph)
				if(lw*lh*2 > area) this.#lastUsed = t, this.#lw = this.#lh = 0
				// Bigger textures are kept for less time. At 4 bytes per pixel: 1MB -> 30s, 16MB -> 2.5s, 64MB -> 1s
				else stale = t-this.#lastUsed > min(30, .5+8589934.592/area)
			}
			if(stale||sw!=this.#sw||this._invalidated||diff||sh!=this.#sh){
				const bound = ctx.loopBoundary()
				this.#sw = sw; this.#sh = sh; this._invalidated = false
				this.#a = a; this.#b = b; this.#c = c; this.#d = d; this.#e = e; this.#f = f; this.#g = g; this.#h = h; this.#i = i
				if(!bound){
					this.#rw = -1; this.#pw = this.#ph = 0
					if(stale) this.#drw.setTarget(0, null), tex.delete(), this.#values[0] = null
				}else{
					this.lastRedraw = t
					const o = this.options
					const x0 = floor(bound.x0*width), rw = ceil(bound.x1*width)-x0
					const y0 = floor(bound.y0*height), rh = ceil(bound.y1*height)-y0
					this.#x0 = x0/width; this.#rw = rw/width; this.#y0 = y0/height; this.#rh = rh/height
					this.#pw = rw; this.#ph = rh
					let nw = rw, nh = rh, realloc = !tex||tex.format!=this.format||tex.mipmaps!=this.mipmaps
					if(!realloc){
						const tw = tex.width, th = tex.height
						if(!this.allowOversized) realloc = tw!=rw||th!=rh
						else if(rw>tw||rh>th){
							// Probably still growing, leave some extra room
							realloc = true
							nw = rw>tw ? min(ceil(rw*1.25), Texture.MAX_WIDTH) : rw*2>tw ? tw : rw
							nh = rh>th ? min(ceil(rh*1.25), Texture.MAX_HEIGHT) : rh*2>th ? th : rh
						}else if(stale){
							nw = max(rw, this.#lw); nh = max(rh, this.#lh)
							realloc = nw*nh*2 <= tw*th
						}
					}
					if(realloc){
						tex?.delete()
						tex = this.#values[0] = Texture(nw, nh, 1, o, this.format, this.mipmaps)
						this.#lastUsed = t; this.#lw = this.#lh = 0
						this.mipmaps = tex.mipmaps; this.format = tex.format
						this.#drw.setTarget(0, tex)
					}
					const uw = rw/tex.width, uh = rh/tex.height
					if(uw!=tex.w||uh!=tex.h){
						tex.w = uw; tex.h = uh
						this.#drw.setViewport(0, 0, rw, rh)
					}
					if(!realloc) this.#drw.clear(0, 0, 0, 0)
					if(tex.options != o) tex.options = o
					this.ictx.reset()
					const irw = 1/this.#rw, irh = 1/this.#rh
					let ct
					if(ctx.perspective)
						(ct = this.#drw2 ??= this.#drw.subPersp()).reset((a-this.#x0*c)*irw,(b-this.#y0*c)*irh,c,(d-this.#x0*f)*irw,(e-this.#y0*f)*irh,f,(g-this.#x0*i)*irw,(h-this.#y0*i)*irh,i)
					else
						(ct = this.#drw).reset(a*irw,b*irh,d*irw,e*irh,(g-this.#x0)*irw,(h-this.#y0)*irh)
					ct.scale(1/sw, 1/sh)
					const postdraw = this.predraw?.(ct, this.ictx, sw, sh)
					this.child.draw(ct, this.ictx, sw, sh)
					postdraw?.()
					if(this.mipmaps) tex.genMipmaps()
				}
			}
			if(this.#rw < 0) return
			const m = ctx.mask&RGBA
			ctx.mask = SET|NEVER
			ctx.shader = $.Shader.DEFAULT
			ctx.draw(vec4.zero)
			ctx.perspective ? ctx.reset(this.#rw, 0, 0, 0, this.#rh, 0, this.#x0, this.#y0, 1) : ctx.reset(this.#rw, 0, 0, this.#rh, this.#x0, this.#y0)
			ctx.mask = m|IF_SET|UNSET
			ctx.shader = this.shader
			ctx.drawv(this.#values)
			if(this.debug) ctx.mask = m, this.debug(ctx)
			ictx.onPointerUpdate((id, ptr) => {
				if(!id) this.#mouseHovering = !!ptr
				if(!ptr) return void this.ictx.setPointer(id, null)
				let p = ctx.unproject(ptr)
				if(p.x >= 0 && p.y >= 0 && p.x < 1 && p.y < 1){
					ptr.x = p.x; ptr.y = p.y
					const p2 = this.ictx.setPointer(id, ptr)
					if(p2) ({x: p2.x, y: p2.y} = ctx.project(p2))
					return p2
				}
				this.ictx.setPointer(id, null)
				// pass
			})
			ictx.onWheel((dx, dy) => {
				if(this.#mouseHovering) return this.ictx.fireWheel(dx, dy)
			})
			ictx.onMouse((dx, dy) => {
				if(this.#mouseHovering) return this.ictx.fireMouse(dx, dy)
			})
			ictx.onKeyUpdate(this.ictx)
			ictx.onGamepadUpdate(this.ictx)
		}
	}
	class ScrollableLayer extends Layer{
		constructor(el, ax, ay){ super(el); this.anchorX = ax; this.anchorY = ay }
		x = 0; y = 0
		scrollSpanX = 0; scrollSpanY = 0
		sensitivity = .0625
		easing = .05
		_velocityX = 0; _velocityY = 0
		scrollbarX = dfs
		scrollbarY = dfs
		get scrollbar(){return this.scrollbarY}
		set scrollbar(a){ this.scrollbarX = this.scrollbarY = a }
		dampVelocity(n){ this._velocityX *= n; this._velocityY *= n }
		predraw(ctx, ictx, w, h){
			let {width, height} = this.child
			width = max(width - w, 0); height = max(height - h, 0)
			const xsctx = this.scrollbarX && width ? ctx.sub() : null
			const ysctx = this.scrollbarY && height ? ctx.sub() : null
			const aw = -width*this.anchorX, ah = -height*this.anchorY
			let {_velocityX: vx, _velocityY: vy} = this
			if(vx||vy){
				const dt2 = dt/this.easing
				if(vx){
					if(abs(vx) > dt2){ const a = sign(vx)*dt2; this._velocityX = vx-a; vx -= a*.5 }
					else this._velocityX = 0, vx *= .5
					this.x += vx*dt2
				}
				if(vy){
					if(abs(vy) > dt2){ const a = sign(vy)*dt2; this._velocityY = vy-a; vy -= a*.5 }
					else this._velocityY = 0, vy *= .5
					this.y += vy*dt2
				}
				this.invalidate()
			}
			if(this.x != (this.x = clamp(this.x, aw, width+aw))) this._velocityX = 0
			if(this.y != (this.y = clamp(this.y, ah, height+ah))) this._velocityY = 0
			const tx = ctx.getTransform()
			ctx.translate(aw-this.x, ah-this.y)
			ictx.onWheel((dx, dy) => {
				if(!ictx.cursor) return
				const p = tx.unproject(ictx.cursor)
				if(p.x < 0 || p.y < 0 || p.x > w || p.y > h) return
				dx *= this.sensitivity; dy *= this.sensitivity
				if(this.easing){
					// Move (dx, dy) in {easing} seconds, following a quadratic curve
					// We assume easing = 1s, as the speed is applied per frame instead of here, for correct behavior when easing is changed mid-animation
					const {_velocityX: vx, _velocityY: vy} = this
					dx = vx*abs(vx)+dx+dx; dy = vy*abs(vy)+dy+dy
					this._velocityX = sqrt(abs(dx))*sign(dx)
					this._velocityY = sqrt(abs(dy))*sign(dy)
				}else this.x += dx, this.y += dy
				this.invalidate()
				return null
			})
			return xsctx || ysctx ? () => {
				if(xsctx){
					xsctx.translate(0, h)
					const iw = 1 / (w + width)
					this.scrollbarX(xsctx, (this.x-aw) * iw, w * iw, w)
				}
				if(ysctx){
					ysctx.translate(w, 0)
					ysctx.multiply(0, -1)
					const ih = 1 / (h + height)
					this.scrollbarY(ysctx, (this.y-ah) * ih, h * ih, h)
				}
			} : undefined
		}
	}
	class Padding extends GUIElement{
		constructor(el, b, l, t, r){ super(); this.child = el; this.bottom = b; this.left = l; this.top = t; this.right = r; this.child.addDependency(this.invalidate) }
		replace(other){
			this.child.removeDependency(this.invalidate)
			void (this.child = other).addDependency(this.invalidate)
		}
		_dimensions(){ return vec2(this.child.width + this.left + this.right, this.child.height + this.bottom + this.top) }
		draw(ctx, ictx, w, h){
			ctx.translate(this.left, this.bottom)
			this.child.draw?.(ctx, ictx, w-this.left-this.right, h-this.top-this.bottom)
		}
	}
	class ParticleContainer extends GUIElementManualValidate{
		width = 0; height = 0
		sized(w, h){ this.width = w; this.height = h; return this }
		#config
		constructor(config){ super(); this.#config = config }
		get config(){ return this.#config }
		set config(c){ this.#config = c; this.#free.length = 0; this.#particles.length = 0 }
		lastT = NaN
		#particles = []
		#free = []
		draw(ctx, a, b, c){
			this._invalidated = false
			ctx = this.#config.prepare?.(ctx, a, b, c) ?? ctx
			const dt = t - this.lastT || 0; this.lastT = t
			const len = this.#particles.length
			if(!len) return
			for(let i = len-1; i >= 0; i--){
				const p = this.#particles[i]
				if(p && this.#config.update(ctx, p, dt)) this.#particles[i] = null, this.#free.push(i)
			}
			if(this.#free.length >= min(len, max(5, len>>1))){
				this.#free.length = 0
				let i = 0
				while(this.#particles[i]) i++
				let j = i+1
				while(j < len){
					const n = this.#particles[j++]
					if(n) this.#particles[i++] = n
				}
				this.#particles.length = i
			}
			this.invalidate()
		}
		add(...a){
			const v = this.#config.init(...a)
			if(!this.#particles.length) this.lastT = t
			if(this.#free.length) this.#particles[this.#free.pop()] = v
			else this.#particles.push(v)
		}
	}
	const GUI = $.GUI = {
		FILL_WIDTH: 1, CLAMP_WIDTH: 2, INHERIT_WIDTH: 3,
		FILL_HEIGHT: 4, CLAMP_HEIGHT: 8, INHERIT_HEIGHT: 12,
		FILL: 5, CLAMP: 10, INHERIT: 15,
		MIDDLE: vec2(.5, .5),
		LEFT: vec2(0, .5),
		RIGHT: vec2(1, .5),
		BOTTOM: vec2(.5, 0),
		TOP: vec2(.5, 1),
		BOTTOM_LEFT: vec2(0, 0),
		BOTTOM_RIGHT: vec2(1, 0),
		TOP_LEFT: vec2(0, 1),
		TOP_RIGHT: vec2(1, 1),
		ZStack: list(zdraw),
		Img: (tex) => new img(tex),
		Text: (rt='', font=null) => {
			if(typeof rt == 'string'){
				const txt = rt
				rt = $.RichText(font)
				if(txt) rt.add(txt)
			}
			return new Text(rt)
		},
		Target: (cb = null, cur = PointerState.POINTER, cur2 = PointerState.POINTER) => new Target(cb,cur,cur2),
		Box: (a,b=.5,c=1,d=0) => new Box(a,b,c,d),
		BoxFill: (a,b=.5,c=max,d) => a.identity ? new BoxFill(a,b,c,d) : new BoxFill(null,1,1,a),
		Transform: (el, fn=Function.prototype, x=.5, y=.5) => new Transform(el,fn,x,y),
		Layer: (el) => new Layer(el),
		ScrollableLayer: (c, ax=0, ay=1) => (typeof ax=='object'&&({x:ax,y:ay}=ax),new ScrollableLayer(c, ax, ay)),
		Padding: (c, b=0, l=b, t=b, r=l) => new Padding(c, b, l, t, r),
		TextField: (f, ...v) => {const a = new _txtfield(0); if(typeof f == 'function') a.transformer = f; else if(f && typeof f == 'object') a.simpleTransformer(f, ...v); return a },
	}
	GUI.Target.NORMAL = 0
	GUI.Target.HOVER = 1
	GUI.Target.CLICK = 2
	GUI.TextField.cursorTimer = () => $.t-ltf
	GUI.TextField.multiline = (f, ...v) => {const a = new _txtfield(2048); if(typeof f == 'function') a.transformer = f; else if(f && typeof f == 'object') a.simpleTransformer(f, ...v); return a }
	GUI.Layer.flashRedraw = function(ctx){ let a = .5-t+this.lastRedraw; if(a>0){ a *= a; ctx.draw(vec4(a,0,0,a)) } }
	$.ParticleContainer = ParticleContainer
	const v4p2 = $.vec4(.2)
	const dfs = $.GUI.ScrollableLayer.defaultScrollbar = (ctx, x, w, width) => {
		ctx.shader = null
		ctx.drawRect(x*width, 0, w*width, .5, v4p2)
	}

	const rem = ({target:t}) => {
		if(t === curf) t.remove(), $.setFocused(curf = null)
		t._field._f&256||(t._field._f|=256,setImmediate(t._field.recalc))
	}
	// putting some stuff here allows us to catch system-defined key repeats
	const keydown = e => {
		ltf = $.t
		const i = e.target, tf = i._field
		if(e.keyCode == 38 || e.keyCode == 40){
			if((tf._f>>1&1)^e.shiftKey) e.keyCode == 38 ? tf.upArrowCb?.() : tf.downArrowCb?.()
			else if(tf._f&2048){ // multiline
				if(tf.sel0 == tf.sel1){
					let i = tf.sel0, i0 = i, idx = tf.sel0pos, j = idx
					while(j) i -= tf.lines[--j].length
					const x = tf.lines[idx].slice(0,i).width
					if(e.keyCode == 38 && idx){
						const pl = tf.lines[idx-1]
						tf.sel0 = tf.sel1 = i0 - i - pl.length + pl.indexAt(x)
					}else if(e.keyCode == 40 && idx < tf.lines.length-1){
						tf.sel0 = tf.sel1 = i0 - i + tf.lines[idx].length + tf.lines[idx+1].indexAt(x)
					}
				}else if(e.keyCode == 38) tf.sel0 = tf.sel1
				else tf.sel1=tf.sel0
			}
		}else if(e.keyCode == 13){
			if((tf._f>>2&1)^e.shiftKey) tf.enterCb?.()
			else if(!(tf._f&4096)) return
		}else if(e.keyCode == 9){
			if((tf._f>>3&1)^e.shiftKey) tf.tabCb?.()
			else if(tf._f&1) tf.insert('\t')
		}else{
			if(tf._f&4096) tf._f |= 8192
			return
		}
		e.preventDefault()
	}
	const crInput = (ml, o) => {
		const i = document.createElement(ml ? 'textarea' : 'input')
		// Chrome requires 1px size in order for some features such as copying to work
		i.style = `width:1px;height:1px;border:0;padding:0;opacity:0;position:fixed;inset:-9px;font-size:16px;font-family:monospace;white-space:nowrap;pointer-events:none`
		i.onblur = rem
		i.onkeydown = keydown
		i.tabIndex = -1
		if(!ml) i.name = '_gamma_' + Date.now()
		i._field = o
		if(!i.spellcheck) i.spellcheck = true
		return i
	}
	const v4 = $.vec4
	let curf = null, ltf = 0
	const defaultSr = (p2, field) => p2.insertLinePass(-1, [field.focus ? v4(0,.2,.4,.6) : v4(.2,.2,.2,.6)], 0, 1)
	const defaultCr = (ctx, font) => {
		if(!font) return
		ctx.shader = null
		if(($.t-ltf)%1<.5) ctx.drawRect(0, font.ascend-1, .05, 1, v4.one)
	}
	class _txtfield extends GUIElementManualValidate{
		_f=0; #s=0; #e=0
		get allowTabs(){return(this._f&1)!=0}
		set allowTabs(a){this._f=this._f&-2|a&1}
		get shiftArrows(){return(this._f&2)!=0}
		set shiftArrows(a){this._f=this._f&-3|-a&2}
		get shiftEnter(){return(this._f&4)!=0}
		set shiftEnter(a){this._f=this._f&-5|-a&4}
		get shiftTab(){return(this._f&8)!=0}
		set shiftTab(a){this._f=this._f&-9|-a&8}
		upArrowCb = null
		downArrowCb = null
		enterCb = null
		tabCb = null
		scrollable = null
		#i
		constructor(t){ super(); this.#i = crInput(t, this); this._f = t }
		setAccessibility(spellcheck = true, autofill = 'auto'){ this.spellcheck = spellcheck; this.autofill = autofill; return this }
		get spellcheck(){ return this.#i.spellcheck }
		set spellcheck(v){ if(this.#i.spellcheck == (v = !!v)) return; this.#i.spellcheck = v; this.#i.autocapitalize = v ? '' : 'off'; v ? this.#i.removeAttribute('autocorrect') : this.#i.setAttribute('autocorrect', 'off') }
		get autofill(){ const a = this.#i.autocomplete; return a ? a !== 'off' ? a.split(' ') : [] : ['auto'] }
		set autofill(a){
			a = Array.isArray(a) ? a.join(' ') : a
			this.#i.autocomplete = a == 'auto' ? '' : a || 'off'
			if((this._f&2048)==0){
				this._f |= 2048
				this.multiline = false
			}
		}
		get value(){
			let v = this.#i.value
			if(this._f&8192 && v.includes('\n')) this.#i.value = v = v.replaceAll('\n',' ')
			return v
		}
		set value(a){
			this.#i.value = a
			if(this._f&4096) this._f |= 8192
			this._f&256||(this._f|=256,setImmediate(this.recalc))
		}
		get sel0(){ return this.#s }
		set sel0(a){
			a >>>= 0
			if(this.#e >= this.#s){
				if(a <= this.#e) this.#i.selectionStart = a
				else{
					this.#i.selectionStart = this.#e
					this.#i.selectionEnd = a
					this.#i.selectionDirection = 'backward'
				}
			}else{
				if(a > this.#e) this.#i.selectionEnd = a
				else{
					this.#i.selectionStart = a
					this.#i.selectionEnd = this.#e
					this.#i.selectionDirection = 'forward'
				}
			}
			this.#s = a
		}
		get sel1(){ return this.#e }
		set sel1(a){
			a >>>= 0
			if(this.#e >= this.#s){
				if(a >= this.#s) this.#i.selectionEnd = a
				else{
					this.#i.selectionStart = a
					this.#i.selectionEnd = this.#s
					this.#i.selectionDirection = 'backward'
				}
			}else{
				if(a < this.#s) this.#i.selectionStart = a
				else{
					this.#i.selectionStart = this.#s
					this.#i.selectionEnd = a
					this.#i.selectionDirection = 'forward'
				}
			}
			this.#e = a
		}
		select(s, e = s){
			if((s >>>= 0) <= (e >>>= 0)){
				this.#i.selectionStart = s
				this.#i.selectionEnd = e
				if(this.#s > this.#e) this.#i.selectionDirection = 'forward'
			}else{
				this.#i.selectionStart = e
				this.#i.selectionEnd = s
				if(this.#s <= this.#e) this.#i.selectionDirection = 'backward'
			}
			this.#s = s; this.#e = e
			this._f&256||(this._f|=256,setImmediate(this.recalc))
		}
		get selStart(){ return min(this.#s, this.#e) }
		get selEnd(){ return max(this.#s, this.#e) }
		get isSelecting(){ return (this._f&512)!=0 }
		#tr=null
		get transformer(){ return this.#tr }
		set transformer(a){ this.#tr!=(this.#tr=a)&&!(this._f&256)&&(this._f|=256,setImmediate(this.recalc)) }
		calcAscend(font, sz=1){ if(!font.ready) return font.then(this.calcAscend.bind(this, font, sz)), this; if(this.lineHeight < 0) this.lineAscend = sz*(1-font.ascend); else this.lineAscend = sz*font.ascend; return this }
		invertWrapDirection(){ this.lineHeight *= -1; this.lineAscend = 1-this.lineAscend; return this }
		simpleTransformer(font, placeholder='', ...v){
			let w = v.slice()
			w[0] = v[0] ? v4.multiply(v[0], .4) : v4(.4)
			this.calcAscend(font)
			this.#tr = value => {
				const p = $.RichText(font)
				if(v.length) p.setTextPass(0, v)
				if(value) p.add(value)
				else{
					p.setTextPass(0, w)
					p.index = false
					p.add(placeholder)
				}
				return p
			}
			this._f&256||(this._f|=256,setImmediate(this.recalc))
			return this
		}
		#cr = defaultCr
		#sr = defaultSr
		#p=null;#pa=null
		#mw=Infinity
		#sw=0; #ew=0; #w=0
		get sel0pos(){return this.#sw}
		get sel1pos(){return this.#ew}
		get multiline(){return(this._f&2048)!=0}
		set multiline(a=true){
			const i = this.#i, v = i.value, f = document.activeElement == i
			const sp = this.#i.spellcheck, af = this.#i.autocomplete
			if(a){
				if(this._f&2048) return
				this.#p = null
				this._f = this._f&~4096 | 2048 | 256
				this.#i = crInput(true, this)
			}else{
				if(!(this._f&2048)) return
				this.#pa = null
				const special = af == 'off'
				this._f = this._f&~(2048|4096) | 256 | (special ? 4096 : 0)
				this.#i = crInput(special, this)
			}
			if(!sp) this.spellcheck = false
			this.#i.autocomplete = af
			if(f) this.focus = true
			else i.remove(), curf == i && $.setFocused(curf = null), this._f&256||(this._f|=256,setImmediate(this.recalc))
			this.#i.value = v
			this.#i.selectionStart = this.#s
			this.#i.selectionEnd = this.#e
			this.#i.selectionDirection = this.#s > this.#e ? 'backward' : 'forward'
		}
		get width(){return this.#w}
		get line(){return this.#p}
		get lines(){return this.#pa}
		get drawCursor(){return this.#cr}
		set drawCursor(a){this.#cr!=(this.#cr=a)&&!(this._f&256)&&(this._f|=256,setImmediate(this.recalc))}
		get selector(){return this.#sr}
		set selector(a){this.#sr!=(this.#sr=a)&&!(this._f&256)&&(this._f|=256,setImmediate(this.recalc))}
		get maxWidth(){return this.#mw}
		set maxWidth(a){this.#mw=a,this._f&256||(this._f|=256,setImmediate(this.recalc))}
		recalc = () => {
			const f = this._f
			if(!(f&256)) return
			const s = min(this.#s, this.#e), e = max(this.#s, this.#e)
			this._f = f&-257
			const v = this.value
			const p = this.#tr?.(v, this) ?? $.RichText()
			if(s == e){
				const p2 = p.slice(s)
				p.trim(s)
				if(!(f&2048)) this.#sw = this.#ew = p.width
				this.#cr&&document.activeElement==this.#i&&p.addCb(this.#cr)
				p.concat(p2)
			}else{
				const p2 = p.slice(s), p3 = p2.slice(e-s)
				p2.trim(e-s)
				p.trim(s)
				if(f&2048){
					this.#sr?.(p2, this)
					p.concat(p2)
				}else{
					this.#sw = p.width
					this.#sr?.(p2, this)
					p.concat(p2)
					this.#ew = p.width
				}
				p.concat(p3)
			}
			if(f&2048){
				const pa = this.#pa = p.break(this.#mw)
				let w = 0
				for(const {width} of pa) if(width>w) w = width
				this.#w = w
				let i = s, l = 0
				while(l < pa.length && i >= 0){
					i -= pa[l++].length
				}
				i = e - s + i + (l ? pa[--l].length : 0)
				this.#sw = l
				while(l < pa.length && i >= 0){
					i -= pa[l++].length
				}
				this.#ew = l?l-1:0
			}else this.#p = p, this.#w = p.width
			if(!p.ready) p.then(() => {this._f&256||(this._f|=256,setImmediate(this.recalc))})
			this.invalidate()
		}
		insert(t='', off = t.length){
			if(this._f&4096) t = t.replaceAll('\n',' ')
			const i = this.#i, s = i.selectionStart
			i.setRangeText(t, s, i.selectionEnd, 'start')
			i.selectionStart = i.selectionEnd = this.#s = this.#e = s + off
		}
		get focus(){ return document.activeElement==this.#i }
		set focus(f = true){
			if(f){
				if(!curf) document.documentElement.append(curf = this.#i)
				else if(curf != this.#i) curf.replaceWith(curf = this.#i)
				else return
				$.setFocused(curf)
				ltf = $.t
				this._f&256||(this._f|=256,setImmediate(this.recalc))
			}else if(curf == this.#i){ const c = curf; curf = null; c.remove(), $.setFocused(null) }
		}
		autoWidth = false
		setAutoWidth(b=true){ this.autoWidth=b; return this }
		lineHeight = 1.3
		lineAscend = .9
		#lc = 0
		#ptrDown = -1
		#onPointerUpdate(ctx, w, h, id, ptr){
			switch(!!ptr){
			case true:
				const {x, y} = ctx.unproject(ptr)
				if(x>=0&&y>=0&&x<w&&y<h) break
			case false:
				if(id == this.#ptrDown){
					// pointer up
					this.#ptrDown = -1
					this._f &= ~1536
				}
				return
			}
			ptr.setHint?.(PointerState.TEXT)
			if(this.#ptrDown == -1 && ptr.pressed){
				this.#ptrDown = id
				// pointer down
				this.focus = true
			}else if(this.#ptrDown != id) return null
			if(!ptr.pressed){
				// pointer up
				this.#ptrDown = -1
				this._f &= ~1536
				return null
			}
			// pointer move
			let {x, y} = ctx.unproject(ptr)
			const sel = this._f>>9&3
			if(sel==3) return null
			let j = 0
			if(this.#p) j = this.#p.indexAt(x)
			else if(this.#pa){
				y = this.lineHeight*this.#pa.length-y
				let i = floor(y/this.lineHeight)
				i = i>=0?i>=this.#pa.length?this.#pa.length-1:i>>>0:0
				j = this.#pa[i].indexAt(x)
				while(i) j += this.#pa[--i].length
			}
			if(sel) this.sel1 = j
			else{
				let seekType = 0, s = j, e = j
				if(this.#lc<0){
					if(this.#lc-(this.#lc=-t) < .3) seekType = 2
					else this.#lc = t
				}else if(this.#lc>0){
					if(this.#lc-(this.#lc=t) > -.3) seekType = 1, this.#lc=-t
				}else this.#lc = t
				this._f |= 512|(seekType>0)<<10
				if(seekType){
					const v = this.#i.value
					const min = 33-seekType
					// Will correctly skip unicode chars too, since we are only scanning for chars <= U+20
					while(v.charCodeAt(e++)>min);
					while(v.charCodeAt(--s)>min);
					s++; e--
				}
				if(s != this.#s || e != this.#e) this.select(s, e)
			}
			return null
		}
		get height(){return this.lineHeight*(this.#pa?this.#pa.length:1)}
		draw(ctx, ictx, w, h){
			this._invalidated = false
			ictx.onPointerUpdate(this.#onPointerUpdate.bind(this, ctx.getTransform(), w, h))
			ictx.onKeyUpdate((key, isDown) => {
				if(this.focus){
					$.captureKeyEvent(this.#i, key, isDown)
					return false
				}
			})
			if(this.autoWidth && this.#mw !== w){ this.#mw = w; this._f|=256; this.recalc() }
			let y = this.lineHeight<0||Object.is(this.lineHeight,-0) ? this.lineAscend : h-this.lineAscend
			if(this.#pa){
				y -= (this.lineHeight-1)*.5
				for(const l of this.#pa){
					ctx.translate(0, y)
					y = -this.lineHeight
					l.draw(ctx.sub())
				}
			}else ctx.translate(0, (y+this.lineHeight-1)*.5), this.#p?.draw(ctx)
			if(this.focus) this.invalidate()
		}
		_setSelectionFrom({ selectionStart: s, selectionEnd: e, selectionDirection: d }){
			ltf = $.t
			if(d == 'backward') this.#s = e, this.#e = s
			else this.#s = s, this.#e = e
			this._f&256||(this._f|=256,setImmediate(this.recalc))
		}
	}
}}
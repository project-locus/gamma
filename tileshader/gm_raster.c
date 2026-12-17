/*
 * gm_raster.c: see glerse/src/gm_raster.h.
 *
 * Build: ./build.sh writes gm_raster.wasm, see there for its imports and exports.
 * Don't build with -ffast-math: NaN/inf checks and exact-rounding tricks rely
 * on IEEE behaviour.
 *
 * Pipeline per triangle and tile
 *   1. Transform vertices to homogeneous pixel space (x, y, w), X = x/w.
 *   2. Clip only if needed: against w >= 1e-19 (Gamma's only depth clip) and
 *      a guard band of 2^29 px around the target, so projected coordinates
 *      stay small. Intersections are always computed from the inside vertex
 *      to the outside one, so two triangles sharing an edge clip it to
 *      bit-identical points.
 *   3. Project, snap to 1/256 px, fan-triangulate the clipped polygon.
 *      Edge functions are integer and exact, with a consistent tie rule, so
 *      shared edges never double-cover or leave gaps.
 *   4. Each edge is classified per tile (misses / contains / crosses); only
 *      crossing edges are evaluated per 8x8 block (coarse) and per pixel
 *      (fine) in partially covered blocks.
 *   5. Interpolation planes come from the unclipped triangle in homogeneous
 *      form (value/w and 1/w are linear in screen space), so clipping never
 *      touches attributes and no per-vertex divide is needed.
 *   6. Consecutive triangles with bit-identical planes and no shared pixel
 *      (such as the two halves of a quad) are drawn by one pipeline call.
 *
 * Lines and points (1 px: Gamma has no width or size) are clipped against
 * the same planes (Liang-Barsky for lines), then drawn by raster_line() and
 * draw_points().
 */
#include "gm_raster.h"
#ifdef __wasm_simd128__
#include <wasm_simd128.h>
#endif

#define SUB_BITS 8
#define SUB_ONE  ((int64_t)1 << SUB_BITS)
#define FX_LIMIT 274877906944.0           /* 2^38: |coord| clamp in 1/256 px (never reached after clipping) */
#define EXACT_LIMIT 1152921504606846976.0 /* 2^60 */
#define W_EPS 1e-19                       /* Gamma writes z = 1e-19, so GL's -w <= z <= w keeps w >= 1e-19 */
#define GUARD 536870912.0                 /* 2^29 px guard band around the target */
#define MAX_POLY 8                        /* triangle clipped by 5 planes */

typedef struct { int64_t x, y; } fx2;
typedef struct { double x, y; } d2;
typedef struct { double x, y, w; } h3;   /* homogeneous pixel position: X = x/w, Y = y/w */
typedef struct { int64_t c, a, b; } edge; /* E(x,y) = c + a*x + b*y, (x,y) = whole pixels from the tile's first sample; inside iff E >= 0 */
typedef struct { double m[3][4]; } xform; /* pixel-scaled matrix, rows x, y, w; columns [const, x, y, (z)] */
typedef struct { double k0[3], k1[3], k2[3]; } basis;     /* plane of value/w for vertex values F: dx = F.k0, dy = F.k1, v = F.k2 */

typedef struct {
	gm_tile tile;            /* per-slot addressing, passed to pipelines */
	uint32_t tx, ty;
	int64_t sx, sy;          /* fixed-point sample position of the tile's first pixel */
	double ox, oy;           /* same, in float pixels */
	double w, h;             /* drawable area: the smallest attachment */
	double vx, vy, vw, vh;   /* viewport */
	const uint64_t *bound;   /* NULL if the tile lies entirely inside the target */
} ctx;

static inline int64_t to_fx(double v){
	v *= (double)SUB_ONE;
	if(v > FX_LIMIT) v = FX_LIMIT; else if(v < -FX_LIMIT) v = -FX_LIMIT;
	return (int64_t)__builtin_floor(v + 0.5);
}

/*
 * p*q + r*s for |inputs| < 2^40 (products up to 2^80, so it doesn't fit in
 * int64 in general). If the result is below 2^60 in magnitude, it is
 * computed exactly by wrapping uint64 arithmetic (correct mod 2^64, and the
 * true value fits) and 1 is returned. Otherwise only the sign is reliable
 * (the double error is about 2^29); *out is INT64_MAX/MIN and 0 is returned.
 */
static inline int dot2(int64_t p, int64_t q, int64_t r, int64_t s, int64_t *out){
	const double d = (double)p * (double)q + (double)r * (double)s;
	if(d >= EXACT_LIMIT){ *out = INT64_MAX; return 0; }
	if(d <= -EXACT_LIMIT){ *out = INT64_MIN; return 0; }
	*out = (int64_t)((uint64_t)p * (uint64_t)q + (uint64_t)r * (uint64_t)s);
	return 1;
}

/* Spread bit i to bit 2i */
static inline uint64_t spread32(uint32_t v){
	uint64_t x = v;
	x = (x | x << 16) & 0x0000FFFF0000FFFFull;
	x = (x | x << 8)  & 0x00FF00FF00FF00FFull;
	x = (x | x << 4)  & 0x0F0F0F0F0F0F0F0Full;
	x = (x | x << 2)  & 0x3333333333333333ull;
	x = (x | x << 1)  & 0x5555555555555555ull;
	return x;
}

static inline void clear_fine(uint64_t *f){ for(unsigned i = 0; i < GM_TILE_QUADS; i++) f[i] = 0; }

/* Mask of the tile pixels inside [x0, x1) x [y0, y1) (tile-relative, 0 <= x0 < x1 <= 32) */
static void bounds_mask(uint32_t x0, uint32_t x1, uint32_t y0, uint32_t y1, uint64_t *b){
	const uint32_t bits = (x1 >= 32 ? ~0u : (1u << x1) - 1) & ~((1u << x0) - 1);
	const uint64_t row = spread32(bits);
	for(uint32_t q = 0; q < GM_TILE_QUADS; q++)
		b[q] = (2*q >= y0 && 2*q < y1 ? row : 0) | (2*q + 1 >= y0 && 2*q + 1 < y1 ? row << 1 : 0);
}

/* Apply bounds, derive coarse/full. Returns 0 if nothing is covered. */
static int finalize(gm_mask *m, const uint64_t *bound){
	if(bound) for(unsigned q = 0; q < GM_TILE_QUADS; q++) m->fine[q] &= bound[q];
	uint32_t coarse = 0, full = 0;
	for(unsigned by = 0; by < 4; by++) for(unsigned bx = 0; bx < 4; bx++){
		const uint64_t seg = 0xFFFFull << (bx * 16);
		uint64_t any = 0, all = seg;
		for(unsigned r = 0; r < 4; r++){ const uint64_t s = m->fine[by*4 + r] & seg; any |= s; all &= s; }
		coarse |= (uint32_t)(any != 0) << (by*4 + bx);
		full   |= (uint32_t)(all == seg) << (by*4 + bx);
	}
	m->coarse = (uint16_t)coarse; m->full = (uint16_t)full;
	return coarse != 0;
}

/*
 * Edges of CCW triangle v[0..2] for this tile. Returns -1 if the triangle
 * misses the tile, else the number of edges crossing it, written to e
 * (0 = the tile is fully inside the triangle).
 */
static int tile_edges(const fx2 *v, int64_t sx, int64_t sy, edge *e){
	const int64_t span = GM_TILE - 1;
	int n = 0;
	for(int i = 0; i < 3; i++){
		const fx2 va = v[i], vb = v[i == 2 ? 0 : i + 1];
		const int64_t A = va.y - vb.y, B = vb.x - va.x;
		int64_t c;
		if(!dot2(A, sx - va.x, B, sy - va.y, &c)){
			if(c < 0) return -1;       /* tile far outside this edge */
			continue;                  /* tile far inside */
		}
		/* Tie rule: of the two directions of an edge, exactly one owns pixels lying on it */
		const int owns = A > 0 || (A == 0 && B < 0);
		c -= !owns;
		const int64_t a = A * SUB_ONE, b = B * SUB_ONE;
		const int64_t lo = c + (a < 0 ? a*span : 0) + (b < 0 ? b*span : 0);
		const int64_t hi = c + (a > 0 ? a*span : 0) + (b > 0 ? b*span : 0);
		if(hi < 0) return -1;
		if(lo >= 0) continue;
		e[n++] = (edge){ c, a, b };
	}
	return n;
}

/* Bit x is set if ev + x*a >= 0, for x < GM_BLOCK. ox is a * { 0, 1 }, a * { 2, 3 }, ... */
typedef int64_t l2 __attribute__((vector_size(16)));
static inline uint32_t row_mask(const l2 *ox, int64_t ev){
#ifdef __wasm_simd128__
	const l2 v = { ev, ev };
	return ~((uint32_t)wasm_i64x2_bitmask((v128_t)(v + ox[0])) | (uint32_t)wasm_i64x2_bitmask((v128_t)(v + ox[1])) << 2
		| (uint32_t)wasm_i64x2_bitmask((v128_t)(v + ox[2])) << 4 | (uint32_t)wasm_i64x2_bitmask((v128_t)(v + ox[3])) << 6);
#else
	uint32_t m = 0;
	for(unsigned x = 0; x < GM_BLOCK; x++) m |= (uint32_t)(ev + ox[x / 2][x % 2] >= 0) << x;
	return m;
#endif
}

/* OR one triangle's coverage into fine (bounds not applied). It's inside the pixels x0..x1, y0..y1 of the tile */
static void raster_tri(const edge *e, int n, uint64_t *fine, unsigned px0, unsigned px1, unsigned py0, unsigned py1){
	if(n == 0){ for(unsigned q = 0; q < GM_TILE_QUADS; q++) fine[q] = ~0ull; return; }
	const int64_t bs = GM_BLOCK - 1;
	l2 ox[3][4];
	for(int i = 0; i < n; i++) for(int k = 0; k < 4; k++) ox[i][k] = (l2){ e[i].a * (2*k), e[i].a * (2*k + 1) };
	for(unsigned by = py0 / GM_BLOCK; by <= py1 / GM_BLOCK; by++) for(unsigned bx = px0 / GM_BLOCK; bx <= px1 / GM_BLOCK; bx++){
		const int64_t x0 = bx * GM_BLOCK, y0 = by * GM_BLOCK;
		int64_t base[3];
		unsigned partial = 0, out = 0;
		for(int i = 0; i < n; i++){
			const int64_t a = e[i].a, b = e[i].b, c = e[i].c + a*x0 + b*y0;
			const int64_t lo = c + (a < 0 ? a*bs : 0) + (b < 0 ? b*bs : 0);
			const int64_t hi = c + (a > 0 ? a*bs : 0) + (b > 0 ? b*bs : 0);
			if(hi < 0){ out = 1; break; }
			if(lo < 0) partial |= 1u << i;
			base[i] = c;
		}
		if(out) continue;
		const unsigned shift = bx * 16;
		if(!partial){
			for(unsigned r = 0; r < 4; r++) fine[by*4 + r] |= 0xFFFFull << shift;
			continue;
		}
		/* Fine: per-pixel test of the edges that cross this block */
		const unsigned first = py0 > (unsigned)y0 ? py0 - (unsigned)y0 : 0, last = py1 - (unsigned)y0 < bs ? py1 - (unsigned)y0 : (unsigned)bs;
		for(unsigned y = first; y <= last; y++){
			uint32_t row = 0xFF;
			for(int i = 0; i < n; i++) if(partial >> i & 1) row &= row_mask(ox[i], base[i] + e[i].b * (int64_t)y);
			const unsigned py = (unsigned)y0 + y;
			if(row) fine[py >> 1] |= (spread32(row) << (py & 1)) << shift;
		}
	}
}

/*
 * ---- Specialised paths ----
 * Once vertices are transformed, everything works in screen space on
 * (x, y, w), so the only thing that changes the code path is P: whether the
 * matrix has a w row (perspective). Everything from here to run_draw() takes
 * P as a compile-time constant and is force-inlined into two instantiations,
 * chosen once per draw. The affine path never tests or divides by w, skips
 * the w clip plane, and keeps inv_w constant.
 *
 * Whether vertices are 3D only matters when fetching them: for 2D the
 * matrix's z column is zero and z is read from a constant, so there is no
 * branch. dims also sets how many pos planes are written and how many
 * bounding-box corners are tested, which are loop bounds, not paths.
 */
#define AI static inline __attribute__((always_inline))

/* The pixel of the tile that a fixed point coordinate is in, or the closest one. s is the centre of the first one */
static inline unsigned tile_px(int64_t v, int64_t s){
	const int64_t p = (v - s + SUB_ONE / 2) >> SUB_BITS;
	return p < 0 ? 0 : p > GM_TILE - 1 ? GM_TILE - 1 : (unsigned)p;
}

/* Gamma's matrix (row-major, rows x, y(, w), columns [const, x, y(, z)]) mapped to viewport pixels */
AI void load_xform(const float *mf, uint32_t dims, const ctx *c, xform *x, const int P){
	const uint32_t cols = dims + 1;
	x->m[0][3] = x->m[1][3] = x->m[2][3] = 0; /* no z column for 2D */
	/* X = vx + vw*sx, so in homogeneous form x' = vw*x + vx*w */
	for(uint32_t k = 0; k < cols; k++){
		const double w = P ? (double)mf[2*cols + k] : (double)(k == 0);
		x->m[2][k] = w;
		x->m[0][k] = mf[k] * c->vw + c->vx * w;
		x->m[1][k] = mf[cols + k] * c->vh + c->vy * w;
	}
}

static const float zero_z = 0;

/* z_ok: vertices have a z component (else z reads the constant 0, and the z column is 0 anyway) */
AI h3 apply(const xform *x, const float *p, int z_ok, const int P){
	const double *m0 = x->m[0], *m1 = x->m[1], *m2 = x->m[2];
	const double z = *(z_ok ? p + 2 : &zero_z);
	h3 r;
	r.x = m0[0] + m0[1]*p[0] + m0[2]*p[1] + m0[3]*z;
	r.y = m1[0] + m1[1]*p[0] + m1[2]*p[1] + m1[3]*z;
	r.w = P ? m2[0] + m2[1]*p[0] + m2[2]*p[1] + m2[3]*z : 1.0;
	return r;
}

AI int finite_h(h3 p, const int P){
	return (p.x - p.x) == 0.0 && (p.y - p.y) == 0.0 && (!P || (p.w - p.w) == 0.0);
}

AI d2 project(h3 p, const int P){
	if(!P) return (d2){ p.x, p.y };
	return (d2){ p.x / p.w, p.y / p.w };
}

/* i counts from 0 in g->first .. first+count, and index_size isn't 0 */
static inline uint32_t index_at(const gm_geometry *g, uint32_t i){
	i += g->first;
	switch(g->index_size){
	case 1:  return ((const uint8_t *)g->indices)[i];
	case 2:  return ((const uint16_t *)g->indices)[i];
	default: return ((const uint32_t *)g->indices)[i];
	}
}

static inline const float *vertex(const gm_geometry *g, uint32_t i){
	return g->verts + (uint64_t)(g->index_size ? index_at(g, i) : g->first + i) * g->stride;
}

/* Vertices from i to the next primitive restart, or to the end */
static inline uint32_t run_length(const gm_geometry *g, uint32_t i){
	uint32_t n = g->count - i;
	if(!g->index_size) return n;
	const uint32_t restart = ~0u >> (32 - 8*g->index_size);
	for(uint32_t k = 0; k < n; k++) if(index_at(g, i + k) == restart) return k;
	return n;
}

/* Bounding box of a sprite in pixels. Returns 0 if nothing can be visible, -1 if it can be anywhere */
typedef struct { double x0, y0, x1, y1; } box;
AI int sprite_box(const xform *x, const gm_geometry *g, box *b, const int P){
	const int z_ok = g->dims == 3, nc = z_ok ? 8 : 4;
	int behind = 0;
	double x0 = 0, x1 = 0, y0 = 0, y1 = 0;
	for(int i = 0; i < nc; i++){
		const float p[3] = { i & 1 ? g->max[0] : g->min[0], i & 2 ? g->max[1] : g->min[1], i & 4 ? g->max[2] : g->min[2] };
		const h3 h = apply(x, p, 1, P); /* p is local, always has 3 entries */
		if(!finite_h(h, P)) return 0;
		if(P && !(h.w >= W_EPS)){ behind++; continue; }
		const d2 q = project(h, P);
		if(behind == i){ x0 = x1 = q.x; y0 = y1 = q.y; } /* first corner (in front) */
		if(q.x < x0) x0 = q.x; if(q.x > x1) x1 = q.x;
		if(q.y < y0) y0 = q.y; if(q.y > y1) y1 = q.y;
	}
	if(P){
		if(behind == nc) return 0; /* w is linear, so the whole box is behind */
		if(behind) return -1;      /* box crosses w = 0: can't bound it in screen space */
	}
	*b = (box){ x0, y0, x1, y1 };
	return 1;
}

/* Conservative test: can the sprite's bounding box touch the tile? */
AI int sprite_touches(const xform *x, const gm_geometry *g, const ctx *c, const int P){
	box b;
	const int r = sprite_box(x, g, &b, P);
	return r < 0 || (r && b.x1 >= c->tx && b.x0 <= c->tx + (double)GM_TILE && b.y1 >= c->ty && b.y0 <= c->ty + (double)GM_TILE);
}

/* ---- Clipping: w >= eps (perspective only) and the guard band ---- */

AI double clip_dist(int k, h3 p, const ctx *c, const int P){
	const double w = P ? p.w : 1.0;
	switch(k){
	case 0:  return w - W_EPS;
	case 1:  return p.x + GUARD * w;
	case 2:  return (c->w + GUARD) * w - p.x;
	case 3:  return p.y + GUARD * w;
	default: return (c->h + GUARD) * w - p.y;
	}
}

/* Always from the inside vertex to the outside one, so shared edges clip identically */
AI h3 isect(h3 i, h3 o, double di, double dout, const int P){
	const double t = di / (di - dout);
	return (h3){ i.x + t*(o.x - i.x), i.y + t*(o.y - i.y), P ? i.w + t*(o.w - i.w) : 1.0 };
}

/* Sutherland-Hodgman. Returns the vertex count, or 0. */
AI int clip_poly(h3 *p, int n, const ctx *c, const int P){
	for(int k = P ? 0 : 1; k < 5; k++){
		double d[MAX_POLY];
		int any_out = 0;
		for(int i = 0; i < n; i++){ d[i] = clip_dist(k, p[i], c, P); any_out |= !(d[i] >= 0); }
		if(!any_out) continue;
		h3 out[MAX_POLY];
		int m = 0;
		for(int i = 0; i < n; i++){
			const int j = i + 1 == n ? 0 : i + 1;
			const int in_i = d[i] >= 0, in_j = d[j] >= 0;
			if(in_i) out[m++] = p[i];
			if(in_i != in_j) out[m++] = in_i ? isect(p[i], p[j], d[i], d[j], P) : isect(p[j], p[i], d[j], d[i], P);
		}
		if(m < 3) return 0;
		for(int i = 0; i < m; i++) p[i] = out[i];
		n = m;
	}
	return n;
}

/* ---- Interpolation planes ---- */

static inline void cross3(const double *a, const double *b, double *r){
	r[0] = a[1]*b[2] - a[2]*b[1];
	r[1] = a[2]*b[0] - a[0]*b[2];
	r[2] = a[0]*b[1] - a[1]*b[0];
}

/*
 * For a triangle with homogeneous pixel vertices v[0..2] (unclipped, any w
 * signs): with M = [x'; y'; w] (rows; columns = vertices, x' = x - ox*w
 * relative to the tile's first sample), value/w = F . M^-1 . (X, Y, 1) and
 * 1/w is the same with F = (1, 1, 1). Without perspective w = 1, and this is
 * the ordinary affine plane through 3 points.
 */
AI int tri_basis(const h3 *v, double ox, double oy, basis *b, const int P){
	const double w0 = P ? v[0].w : 1.0, w1 = P ? v[1].w : 1.0, w2 = P ? v[2].w : 1.0;
	const double R0[3] = { v[0].x - ox*w0, v[1].x - ox*w1, v[2].x - ox*w2 };
	const double R1[3] = { v[0].y - oy*w0, v[1].y - oy*w1, v[2].y - oy*w2 };
	const double R2[3] = { w0, w1, w2 };
	cross3(R1, R2, b->k0); cross3(R2, R0, b->k1); cross3(R0, R1, b->k2);
	const double det = R0[0]*b->k0[0] + R0[1]*b->k0[1] + R0[2]*b->k0[2];
	if(det == 0 || det - det != 0) return 0;
	const double id = 1.0 / det;
	for(int i = 0; i < 3; i++){ b->k0[i] *= id; b->k1[i] *= id; b->k2[i] *= id; }
	return 1;
}

static inline gm_plane plane_of(const basis *b, double f0, double f1, double f2){
	return (gm_plane){
		(float)(f0*b->k2[0] + f1*b->k2[1] + f2*b->k2[2]),
		(float)(f0*b->k0[0] + f1*b->k0[1] + f2*b->k0[2]),
		(float)(f0*b->k1[0] + f1*b->k1[1] + f2*b->k1[2]),
	};
}

static inline gm_plane plane_bits(float raw){ return (gm_plane){ raw, 0, 0 }; }

/*
 * Merged 2D sprites: planes straight from the matrix. N maps (1, u, v) to
 * (x', y', w), so (1, u, v)/w = N^-1 . (X, Y, 1): row 0 of N^-1 is 1/w,
 * rows 1 and 2 are u/w and v/w. Exact for the whole sprite, any geometry.
 */
AI int matrix_planes(const xform *x, const ctx *c, gm_frag *frag, gm_plane *pl, const int P){
	double A[3], B[3], W[3], C0[3], C1[3], C2[3];
	for(int k = 0; k < 3; k++){
		W[k] = P ? x->m[2][k] : (double)(k == 0);
		A[k] = x->m[0][k] - c->ox * W[k];
		B[k] = x->m[1][k] - c->oy * W[k];
	}
	cross3(B, W, C0); cross3(W, A, C1); cross3(A, B, C2);
	const double det = A[0]*C0[0] + A[1]*C0[1] + A[2]*C0[2];
	if(det == 0 || det - det != 0) return 0;
	const double id = 1.0 / det;
	if(P) frag->inv_w = (gm_plane){ (float)(C2[0]*id), (float)(C0[0]*id), (float)(C1[0]*id) };
	pl[0] = (gm_plane){ (float)(C2[1]*id), (float)(C0[1]*id), (float)(C1[1]*id) };
	pl[1] = (gm_plane){ (float)(C2[2]*id), (float)(C0[2]*id), (float)(C1[2]*id) };
	return 1;
}

/* ---- Primitives ---- */

static inline void call(const ctx *c, const gm_draw *d, const gm_mask *mask, const gm_frag *frag){
	d->pipeline(&c->tile, mask, frag);
}

/*
 * Points: no interpolation. With perspective, planes still follow the
 * value/w convention (v = value * 1/w, inv_w = 1/w) so a pipeline compiled
 * for perspective divides back to the value; flat/integer stay raw bits.
 */
AI void draw_points(const ctx *c, const gm_draw *d, uint32_t start, uint32_t cnt, const xform *x, gm_frag *frag, gm_plane *pl, const int P){
	const gm_geometry *g = d->geo;
	const uint32_t dims = g->dims;
	const int z_ok = dims == 3;
	gm_mask mask;
	for(uint32_t i = 0; i < cnt; i++){
		const float *vt = vertex(g, start + i);
		const h3 h = apply(x, vt, z_ok, P);
		if(!finite_h(h, P) || (P && !(h.w >= W_EPS))) continue;
		const d2 q = project(h, P);
		const double rx = q.x - c->tx, ry = q.y - c->ty;
		if(!(rx >= 0 && rx < GM_TILE && ry >= 0 && ry < GM_TILE)) continue;
		const unsigned px = (unsigned)rx, py = (unsigned)ry; /* floor: covers the pixel containing the point */
		clear_fine(mask.fine);
		mask.fine[py >> 1] = 1ull << (2*px + (py & 1));
		if(!finalize(&mask, c->bound)) continue;
		if(P){
			const double iw = 1.0 / h.w;
			frag->inv_w = (gm_plane){ (float)iw, 0, 0 };
			for(uint32_t k = 0; k < dims + g->n_attrs; k++)
				pl[k] = k >= dims && (g->flat_mask >> (k - dims) & 1) ? plane_bits(vt[k]) : (gm_plane){ (float)(vt[k] * iw), 0, 0 };
		}else{
			for(uint32_t k = 0; k < dims + g->n_attrs; k++) pl[k] = plane_bits(vt[k]);
		}
		call(c, d, &mask, frag);
	}
}

AI h3 lerp_h3(h3 a, h3 b, double s, const int P){
	return (h3){ a.x + s*(b.x - a.x), a.y + s*(b.y - a.y), P ? a.w + s*(b.w - a.w) : 1.0 };
}

/* L1 distance from (cx, cy) to the segment a + t*(dx, dy), t in [0, 1] (piecewise linear, convex: check the kinks) */
static inline double l1_to_segment(d2 a, double dx, double dy, double cx, double cy){
	double best = __builtin_fabs(a.x - cx) + __builtin_fabs(a.y - cy);
	const double ts[3] = { 1, dx != 0 ? (cx - a.x) / dx : 1, dy != 0 ? (cy - a.y) / dy : 1 };
	for(int k = 0; k < 3; k++){
		const double t = ts[k] < 0 ? 0 : ts[k] > 1 ? 1 : ts[k];
		const double d = __builtin_fabs(a.x + t*dx - cx) + __builtin_fabs(a.y + t*dy - cy);
		if(d < best) best = d;
	}
	return best;
}

/*
 * 1-pixel line, GL's diamond-exit rule exactly: a pixel is drawn iff the
 * segment passes through its diamond |x - cx| + |y - cy| < 1/2 and leaves it,
 * i.e. the end point b is not inside. So a strip's shared vertex is drawn
 * once, by the segment that starts there. Candidates are enumerated along
 * the major axis (at most 3 per column/row), and everything is computed in
 * global pixel coordinates, so every tile makes the same decisions.
 * Screen-space only: shared by all four paths.
 */
static int raster_line(d2 a, d2 b, const ctx *c, uint64_t *fine){
	const double dx = b.x - a.x, dy = b.y - a.y;
	const int xmajor = __builtin_fabs(dx) >= __builtin_fabs(dy);
	const double ma = xmajor ? a.x : a.y, mb = xmajor ? b.x : b.y;
	const double na = xmajor ? a.y : a.x, nb = xmajor ? b.y : b.x;
	const int64_t tm = xmajor ? c->tx : c->ty, tn = xmajor ? c->ty : c->tx;
	/* Columns whose diamonds can reach the segment's extent on the major axis */
	int64_t i0 = (int64_t)__builtin_floor(ma < mb ? ma : mb) - 1, i1 = (int64_t)__builtin_floor(ma < mb ? mb : ma);
	if(i0 < tm) i0 = tm;
	if(i1 > tm + (int64_t)GM_TILE - 1) i1 = tm + GM_TILE - 1;
	int hit = 0;
	for(int64_t i = i0; i <= i1; i++){
		const double cm = (double)i + 0.5;
		double t = (cm - ma) / (mb - ma);
		t = t < 0 ? 0 : t > 1 ? 1 : t;
		const int64_t j0 = (int64_t)__builtin_floor(na + t*(nb - na));
		for(int64_t j = j0 - 1; j <= j0 + 1; j++){
			if(j < tn || j >= tn + (int64_t)GM_TILE) continue;
			const double cn = (double)j + 0.5;
			const double cx = xmajor ? cm : cn, cy = xmajor ? cn : cm;
			if(!(l1_to_segment(a, dx, dy, cx, cy) < 0.5)) continue;          /* misses the diamond */
			if(__builtin_fabs(b.x - cx) + __builtin_fabs(b.y - cy) < 0.5) continue; /* ends inside: doesn't exit */
			const unsigned px = (unsigned)(xmajor ? i - tm : j - tn), py = (unsigned)(xmajor ? j - tn : i - tm);
			fine[py >> 1] |= 1ull << (2*px + (py & 1));
			hit = 1;
		}
	}
	return hit;
}

/*
 * Plane of a value g along a line from a to b: GL interpolates by
 * t = ((p - a).(b - a)) / |b - a|^2, which is linear in screen space, and
 * value/w and 1/w are linear in t. ga, gb are value/w at the (clipped) ends.
 */
static inline gm_plane line_plane(double ga, double gb, double t0, double ux, double uy){
	const double dg = gb - ga;
	return (gm_plane){ (float)(ga + dg*t0), (float)(dg*ux), (float)(dg*uy) };
}

AI void draw_lines(const ctx *c, const gm_draw *d, uint32_t start, uint32_t cnt, const xform *x, gm_frag *frag, gm_plane *pl, const int P){
	const gm_geometry *g = d->geo;
	const uint32_t prim = g->type & GM_PRIM_MASK, dims = g->dims;
	const int z_ok = dims == 3;
	const uint32_t nseg = prim == GM_LINES ? cnt / 2 : cnt < 2 ? 0 : prim == GM_LINE_LOOP ? cnt : cnt - 1;
	gm_mask mask;
	for(uint32_t s = 0; s < nseg; s++){
		const uint32_t ia = prim == GM_LINES ? 2*s : s;
		const uint32_t ib = prim == GM_LINES ? 2*s + 1 : s + 1 == cnt ? 0 : s + 1;
		const float *va = vertex(g, start + ia), *vb = vertex(g, start + ib);
		const h3 ha = apply(x, va, z_ok, P), hb = apply(x, vb, z_ok, P);
		if(!finite_h(ha, P) || !finite_h(hb, P)) continue;

		/* Liang-Barsky against the same planes as triangles */
		double s0 = 0, s1 = 1;
		int ok = 1;
		for(int k = P ? 0 : 1; k < 5 && ok; k++){
			const double da = clip_dist(k, ha, c, P), db = clip_dist(k, hb, c, P);
			if(da >= 0 && db >= 0) continue;
			if(da < 0 && db < 0){ ok = 0; break; }
			const double t = da / (da - db);
			if(da < 0){ if(t > s0) s0 = t; } else if(t < s1) s1 = t;
			ok = s0 < s1;
		}
		if(!ok) continue;
		const h3 pa = s0 > 0 ? lerp_h3(ha, hb, s0, P) : ha, pb = s1 < 1 ? lerp_h3(ha, hb, s1, P) : hb;
		const d2 a = project(pa, P), b = project(pb, P);
		const double dx = b.x - a.x, dy = b.y - a.y, l2 = dx*dx + dy*dy;
		if(!(l2 > 0)) continue;

		clear_fine(mask.fine);
		if(!raster_line(a, b, c, mask.fine) || !finalize(&mask, c->bound)) continue;

		const double ux = dx / l2, uy = dy / l2, t0 = (c->ox - a.x)*ux + (c->oy - a.y)*uy;
		const double iwa = P ? 1.0 / pa.w : 1.0, iwb = P ? 1.0 / pb.w : 1.0;
		if(P) frag->inv_w = line_plane(iwa, iwb, t0, ux, uy);
		for(uint32_t k = 0; k < dims + g->n_attrs; k++){
			if(k >= dims && (g->flat_mask >> (k - dims) & 1)){ pl[k] = plane_bits(vb[k]); continue; } /* last vertex provokes */
			const double fa = va[k], fb = vb[k];
			pl[k] = line_plane((fa + s0*(fb - fa)) * iwa, (fa + s1*(fb - fa)) * iwb, t0, ux, uy);
		}
		call(c, d, &mask, frag);
	}
}

/* Whether n planes have the same bits */
typedef uint32_t __attribute__((may_alias)) word;
static inline int same_planes(const gm_plane *a, const gm_plane *b, uint32_t n){
	const word *x = (const word *)a, *y = (const word *)b;
	for(uint32_t i = 0; i < 3*n; i++) if(x[i] != y[i]) return 0;
	return 1;
}
static inline int overlaps(const uint64_t *a, const uint64_t *b){
	uint64_t any = 0;
	for(unsigned q = 0; q < GM_TILE_QUADS; q++) any |= a[q] & b[q];
	return any != 0;
}

AI void draw_triangles(const ctx *c, const gm_draw *d, uint32_t start, uint32_t cnt, const xform *x, gm_frag *frag, gm_plane *pl, const int P){
	const gm_geometry *g = d->geo;
	const uint32_t prim = g->type & GM_PRIM_MASK, dims = g->dims, np = dims + g->n_attrs;
	const int z_ok = dims == 3;
	/* Merging needs pos to be a function of screen position, so 2D vertices only */
	const int merge = !z_ok && (g->flags & GM_GEO_DISJOINT) && g->n_attrs == 0;
	const uint32_t ntri = prim == GM_TRIANGLES ? cnt / 3 : cnt >= 3 ? cnt - 2 : 0;
	gm_mask mask;
	edge e[3];
	/*
	 * Otherwise, consecutive triangles with bit-identical planes, inv_w and
	 * facing, that share no pixel, are drawn by one call: the two halves of a
	 * quad, or any flat surface whose attributes are linear across it. Each
	 * pixel gets exactly the inputs it would get from its own call, and the
	 * order of disjoint pixels doesn't matter, so the result is the same.
	 * acc holds their coverage, and pl, frag->inv_w and frag->front their inputs.
	 */
	gm_mask acc;
	gm_plane npl[3 + GM_MAX_ATTRS], niw = frag->inv_w;
	int pending = 0;

	if(merge){
		if(!matrix_planes(x, c, frag, pl, P)) return;
		clear_fine(mask.fine);
	}
	for(uint32_t t = 0; t < ntri; t++){
		uint32_t idx[3];
		if(prim == GM_TRIANGLES){ idx[0] = 3*t; idx[1] = 3*t + 1; idx[2] = 3*t + 2; }
		else if(prim == GM_TRIANGLE_FAN){ idx[0] = 0; idx[1] = t + 1; idx[2] = t + 2; }
		/* Strip: odd triangles are reversed so all share one winding (as in GL), last vertex still provokes */
		else if(t & 1){ idx[0] = t + 1; idx[1] = t; idx[2] = t + 2; }
		else{ idx[0] = t; idx[1] = t + 1; idx[2] = t + 2; }

		const float *vt[3];
		h3 hv[3], poly[MAX_POLY];
		int ok = 1;
		for(int k = 0; k < 3; k++){
			vt[k] = vertex(g, start + idx[k]);
			poly[k] = hv[k] = apply(x, vt[k], z_ok, P);
			ok &= finite_h(hv[k], P);
		}
		if(!ok) continue;
		const int n = clip_poly(poly, 3, c, P);
		if(!n) continue;

		/* Visible winding (y-up pixel space: area > 0 is counterclockwise on screen) */
		d2 pp[MAX_POLY];
		for(int i = 0; i < n; i++) pp[i] = project(poly[i], P);
		double area = 0;
		for(int i = 1; i + 1 < n; i++)
			area += (pp[i].x - pp[0].x) * (pp[i+1].y - pp[0].y) - (pp[i+1].x - pp[0].x) * (pp[i].y - pp[0].y);
		if(!(area != 0)) continue;
		const int ccw = area > 0;
		if((g->type & GM_CW_ONLY) && ccw) continue;
		if((g->type & GM_CCW_ONLY) && !ccw) continue;
		if(merge) frag->front = ccw;

		if(!merge) clear_fine(mask.fine);
		const fx2 f0 = { to_fx(pp[0].x), to_fx(pp[0].y) };
		fx2 prev = { to_fx(pp[1].x), to_fx(pp[1].y) };
		int hit = 0;
		for(int i = 1; i + 1 < n; i++){
			const fx2 next = { to_fx(pp[i+1].x), to_fx(pp[i+1].y) };
			fx2 v[3] = { f0, prev, next };
			prev = next;
			int64_t a;
			dot2(v[1].x - v[0].x, v[2].y - v[0].y, v[0].x - v[2].x, v[1].y - v[0].y, &a);
			if(a == 0 || (a > 0) != ccw) continue; /* snapped to nothing, or a sliver that flipped */
			if(!ccw){ const fx2 s = v[1]; v[1] = v[2]; v[2] = s; } /* edges assume CCW */
			const int ne = tile_edges(v, c->sx, c->sy, e);
			if(ne < 0) continue;
			/* A pixel's centre can only be inside from the one that has the lowest coordinate to the one that has the highest */
			int64_t lx = v[0].x, hx = lx, ly = v[0].y, hy = ly;
			for(int k = 1; k < 3; k++){
				if(v[k].x < lx) lx = v[k].x; if(v[k].x > hx) hx = v[k].x;
				if(v[k].y < ly) ly = v[k].y; if(v[k].y > hy) hy = v[k].y;
			}
			raster_tri(e, ne, mask.fine, tile_px(lx, c->sx), tile_px(hx, c->sx), tile_px(ly, c->sy), tile_px(hy, c->sy));
			hit = 1;
		}
		if(merge || !hit) continue;
		if(!finalize(&mask, c->bound)) continue;

		basis b;
		if(!tri_basis(hv, c->ox, c->oy, &b, P)) continue;
		if(P) niw = plane_of(&b, 1, 1, 1);
		for(uint32_t k = 0; k < dims; k++) npl[k] = plane_of(&b, vt[0][k], vt[1][k], vt[2][k]);
		for(uint32_t k = 0; k < g->n_attrs; k++){
			const uint32_t o = dims + k;
			npl[o] = g->flat_mask >> k & 1 ? plane_bits(vt[2][o]) : plane_of(&b, vt[0][o], vt[1][o], vt[2][o]);
		}
		if(pending && frag->front == (uint32_t)ccw && (!P || same_planes(&niw, &frag->inv_w, 1))
			&& same_planes(npl, pl, np) && !overlaps(acc.fine, mask.fine)){
			for(unsigned q = 0; q < GM_TILE_QUADS; q++) acc.fine[q] |= mask.fine[q];
			continue;
		}
		if(pending && finalize(&acc, 0)) call(c, d, &acc, frag);
		pending = 1;
		acc = mask;
		frag->front = ccw;
		frag->inv_w = niw;
		for(uint32_t k = 0; k < np; k++) pl[k] = npl[k];
	}
	if(pending && finalize(&acc, 0)) call(c, d, &acc, frag);
	if(merge && finalize(&mask, c->bound)) call(c, d, &mask, frag);
}

AI void run_sprites(const ctx *c, const gm_draw *d, uint32_t first, uint32_t count, const int P){
	const gm_geometry *g = d->geo;
	const uint32_t prim = g->type & GM_PRIM_MASK, dims = g->dims;
	gm_plane pl[3 + GM_MAX_ATTRS];
	/* Without perspective inv_w is the constant 1 and is never rewritten */
	gm_frag frag = { 0, d->bindings, { 1, 0, 0 }, (uint32_t)P, dims, pl, dims + g->n_attrs, d->stencil & 127, 1 };
	const uint8_t *spr = d->sprites + (uintptr_t)first * d->stride;
	for(uint32_t s = 0; s < count; s++, spr += d->stride){
		xform x;
		load_xform((const float *)(spr + d->mat_offset), dims, c, &x, P);
		if(!sprite_touches(&x, g, c, P)) continue;
		frag.sprite = spr;
		/* Each part between primitive restarts is drawn on its own. Without indices there is one */
		for(uint32_t i = 0, n; i < g->count; i += n + 1){
			n = run_length(g, i);
			if(prim == GM_POINTS) draw_points(c, d, i, n, &x, &frag, pl, P);
			else if(prim < GM_TRIANGLES) draw_lines(c, d, i, n, &x, &frag, pl, P);
			else draw_triangles(c, d, i, n, &x, &frag, pl, P);
		}
	}
}

/* The two instantiations */
static __attribute__((noinline)) void run_affine(const ctx *c, const gm_draw *d, uint32_t first, uint32_t count){ run_sprites(c, d, first, count, 0); } /* Drw2D, Drw3t2D */
static __attribute__((noinline)) void run_persp (const ctx *c, const gm_draw *d, uint32_t first, uint32_t count){ run_sprites(c, d, first, count, 1); } /* Drw2t3D, Drw3D */

/* 0: nothing to draw, 1: affine, 2: perspective */
static int draw_kind(const gm_draw *d){
	const gm_geometry *g = d->geo;
	if(!g || !d->pipeline || g->n_attrs > GM_MAX_ATTRS) return 0;
	if((g->type & GM_PRIM_MASK) > GM_TRIANGLE_FAN) return 0;
	if(g->index_size > 4 || g->index_size == 3) return 0;
	/* NEVER with no write op: nothing can change, skip the whole draw */
	if((d->stencil & GM_ST_TEST) == GM_ST_NEVER && !(d->stencil & GM_ST_OPS)) return 0;
	switch(g->dims * 16 + d->mat_floats){
	case 2*16 + 6: case 3*16 + 8:  return 1;
	case 2*16 + 9: case 3*16 + 12: return 2;
	default: return 0; /* matrix doesn't match the geometry */
	}
}

static void run_draw(const ctx *c, const gm_draw *d, uint32_t first, uint32_t count){
	const int kind = draw_kind(d);
	if(kind == 1) run_affine(c, d, first, count);
	else if(kind) run_persp(c, d, first, count);
}

int gm_target_area(const gm_target *t, uint32_t *w, uint32_t *h){
	const uint32_t n = t->n < GM_MAX_TARGETS ? t->n : GM_MAX_TARGETS;
	uint32_t aw = ~0u, ah = ~0u;
	for(uint32_t k = 0; k < n; k++) if(t->att[k].base){
		if(t->att[k].width < aw) aw = t->att[k].width;
		if(t->att[k].height < ah) ah = t->att[k].height;
	}
	*w = aw; *h = ah;
	return aw != ~0u && aw && ah;
}

static void viewport_of(const gm_target *t, uint32_t aw, uint32_t ah, ctx *c){
	c->w = aw; c->h = ah;
	c->vx = t->vw ? t->vx : 0; c->vy = t->vw ? t->vy : 0;
	c->vw = t->vw ? t->vw : aw; c->vh = t->vw ? t->vh : ah;
}

/* Returns 0 if there is nothing to draw in the tile. bound: GM_TILE_QUADS long, used by c */
static int begin_tile(const gm_target *t, uint32_t tx, uint32_t ty, ctx *cp, uint64_t *bound){
	const uint32_t n = t->n < GM_MAX_TARGETS ? t->n : GM_MAX_TARGETS;
	uint32_t aw, ah;
	if(!gm_target_area(t, &aw, &ah)) return 0;

	/* Viewport, and the part of it inside the area and this tile */
	const int64_t vx = t->vw ? t->vx : 0, vy = t->vw ? t->vy : 0;
	const int64_t vw = t->vw ? t->vw : aw, vh = t->vw ? t->vh : ah;
	int64_t x0 = vx > 0 ? vx : 0, y0 = vy > 0 ? vy : 0;
	int64_t x1 = vx + vw < (int64_t)aw ? vx + vw : aw, y1 = vy + vh < (int64_t)ah ? vy + vh : ah;
	x0 -= tx; x1 -= tx; y0 -= ty; y1 -= ty;
	if(x0 < 0) x0 = 0; if(y0 < 0) y0 = 0;
	if(x1 > GM_TILE) x1 = GM_TILE; if(y1 > GM_TILE) y1 = GM_TILE;
	if(x0 >= x1 || y0 >= y1) return 0;

	ctx c;
	c.tx = tx; c.ty = ty;
	c.sx = (int64_t)tx * SUB_ONE + SUB_ONE / 2;
	c.sy = (int64_t)ty * SUB_ONE + SUB_ONE / 2;
	c.ox = tx + 0.5; c.oy = ty + 0.5;
	viewport_of(t, aw, ah, &c);
	c.bound = 0;
	if(x0 > 0 || y0 > 0 || x1 < GM_TILE || y1 < GM_TILE){
		bounds_mask((uint32_t)x0, (uint32_t)x1, (uint32_t)y0, (uint32_t)y1, bound);
		c.bound = bound;
	}

	c.tile.x = tx; c.tile.y = ty; c.tile.n = n;
	for(uint32_t k = 0; k < GM_MAX_TARGETS; k++){
		const int on = k < n && t->att[k].base;
		c.tile.base[k] = on ? t->att[k].base : 0;
		c.tile.pix[k] = on ? ty * GM_STRIDE(t->att[k].width) + 2u * tx : 0;
		c.tile.row[k] = on ? 2u * GM_STRIDE(t->att[k].width) : 0;
	}
	*cp = c;
	return 1;
}

void gm_raster_tile(const gm_target *t, uint32_t tx, uint32_t ty, const gm_draw *draws, uint32_t n_draws){
	uint64_t bound[GM_TILE_QUADS];
	ctx c;
	if(!begin_tile(t, tx, ty, &c, bound)) return;
	for(uint32_t i = 0; i < n_draws; i++) run_draw(&c, &draws[i], 0, draws[i].count);
}

/*
 * ---- Bins ----
 * Testing every sprite in every tile is too slow with many sprites. So first,
 * each sprite sets its bit in a bitmap for every row and every column of tiles
 * that its bounding box touches. The sprites of a tile are then row & column.
 * Sprites are numbered through all draws of the pass. Each block of
 * GM_BIN_SPRITES has its bitmaps next to each other: rows, then columns.
 */
#define BLOCK_WORDS (GM_BIN_SPRITES / 64)
#define TILES(size) (((size) + GM_TILE - 1) / GM_TILE)

static inline void set_bits(uint64_t *maps, double lo, double hi, uint32_t n, uint32_t i){
	/* Same as sprite_touches(): the edges count */
	if(!(hi >= 0 && lo <= (double)n * GM_TILE)) return;
	const uint32_t first = lo > GM_TILE ? (uint32_t)__builtin_ceil(lo / GM_TILE) - 1 : 0;
	const uint32_t last = hi < (double)(n - 1) * GM_TILE ? (uint32_t)(hi / GM_TILE) : n - 1;
	for(uint32_t k = first; k <= last; k++) maps[k * BLOCK_WORDS + i / 64] |= 1ull << i % 64;
}

AI void bin_sprites(const gm_draw *d, const ctx *c, uint32_t s, uint32_t end, uint32_t i, uint64_t *rows, uint32_t nr, uint64_t *cols, uint32_t nc, const int P){
	for(; s < end; s++, i++){
		xform x;
		box b;
		load_xform((const float *)(d->sprites + (uintptr_t)s * d->stride + d->mat_offset), d->geo->dims, c, &x, P);
		const int r = sprite_box(&x, d->geo, &b, P);
		if(!r) continue;
		if(r < 0) b = (box){ 0, 0, c->w, c->h };
		set_bits(rows, b.y0, b.y1, nr, i);
		set_bits(cols, b.x0, b.x1, nc, i);
	}
}

void gm_bin_block(const gm_target *t, const gm_draw *draws, uint32_t n_draws, void *bins, uint32_t block){
	uint32_t aw, ah;
	if(!gm_target_area(t, &aw, &ah)) return;
	ctx c;
	viewport_of(t, aw, ah, &c);
	const uint32_t nr = TILES(ah), nc = TILES(aw);
	uint64_t *rows = (uint64_t *)bins + (uintptr_t)block * BLOCK_WORDS * (nr + nc), *cols = rows + nr * BLOCK_WORDS;
	for(uint32_t k = 0; k < (nr + nc) * BLOCK_WORDS; k++) rows[k] = 0;
	uint32_t first = block * GM_BIN_SPRITES, i = 0; /* first sprite wanted, from the current draw on, and how many were done */
	for(const gm_draw *d = draws; d < draws + n_draws && i < GM_BIN_SPRITES; d++){
		if(first >= d->count){ first -= d->count; continue; }
		const uint32_t n = d->count - first < GM_BIN_SPRITES - i ? d->count - first : GM_BIN_SPRITES - i;
		const int kind = draw_kind(d);
		if(kind == 1) bin_sprites(d, &c, first, first + n, i, rows, nr, cols, nc, 0);
		else if(kind) bin_sprites(d, &c, first, first + n, i, rows, nr, cols, nc, 1);
		i += n; first = 0;
	}
}

void gm_raster_bins(const gm_target *t, uint32_t tx, uint32_t ty, const gm_draw *draws, uint32_t n_draws, const void *bins, uint32_t blocks){
	uint64_t bound[GM_TILE_QUADS];
	uint32_t aw, ah;
	ctx c;
	if(!begin_tile(t, tx, ty, &c, bound) || !gm_target_area(t, &aw, &ah)) return;
	const uint32_t nr = TILES(ah), nc = TILES(aw);
	const uint64_t *row = (const uint64_t *)bins + ty / GM_TILE * BLOCK_WORDS, *col = (const uint64_t *)bins + (nr + tx / GM_TILE) * BLOCK_WORDS;
	const gm_draw *d = draws;
	uint32_t base = 0; /* number of d's first sprite */
	for(uint32_t b = 0; b < blocks; b++, row += BLOCK_WORDS * (nr + nc), col += BLOCK_WORDS * (nr + nc))
		for(uint32_t k = 0; k < BLOCK_WORDS; k++)
			for(uint64_t m = row[k] & col[k]; m;){
				const uint32_t lo = (uint32_t)__builtin_ctzll(m), s = b * GM_BIN_SPRITES + k * 64 + lo;
				while(s - base >= d->count) base += d++->count;
				/* Sprites next to each other, of the same draw */
				const uint64_t gap = ~(m >> lo);
				uint32_t n = gap ? (uint32_t)__builtin_ctzll(gap) : 64;
				if(n > d->count - (s - base)) n = d->count - (s - base);
				run_draw(&c, d, s - base, n);
				m = lo + n < 64 ? m >> (lo + n) << (lo + n) : 0;
			}
}

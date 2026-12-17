/*
 * gm_work.c: command lists (gm_run), uploads, readback, mipmaps and clears, see
 * gm_raster.h.
 *
 * A command is split into parts, numbered in the order in which they may run.
 * Workers take the next number with an atomic add, so each part runs once.
 * Parts never write the same bytes: all but passes are split by quad rows,
 * which are contiguous in sawtooth order.
 */
#include "gm_raster.h"

#define AI static inline __attribute__((always_inline))
#define BAND 16384u              /* pixels per part, roughly */
#define SPAN 64u                 /* pixels converted or filtered at a time, on the stack */

typedef float f4 __attribute__((vector_size(16)));
/* Pixels, with any alignment */
typedef uint8_t px1;
typedef uint16_t __attribute__((aligned(1), may_alias)) px2;
typedef uint32_t __attribute__((aligned(1), may_alias)) px4;
typedef uint64_t __attribute__((aligned(1), may_alias)) px8;
typedef f4 __attribute__((aligned(1), may_alias)) px16;

static inline uint32_t level_size(uint32_t n, uint32_t level){ n >>= level; return n ? n : 1; }
/* Quad rows per part, for a level this wide */
static inline uint32_t band_rows(uint32_t w){ const uint32_t n = BAND / (2u * GM_STRIDE(w)); return n ? n : 1; }
static inline uint32_t bands(uint32_t quad_rows, uint32_t per){ return (quad_rows + per - 1) / per; }

/* ---- Uploads and readback ---- */

/* n pixels of rows a (even) and b (odd) into a quad row from d on. One may be NULL: its pixels are kept */
#define WEAVE(T) static void weave_##T(uint8_t *restrict d, const uint8_t *restrict a, const uint8_t *restrict b, uint32_t n){ \
	T *restrict o = (T *)d; const T *restrict p = (const T *)a, *restrict q = (const T *)b; \
	if(p && q) for(uint32_t x = 0; x < n; x++){ o[2*x] = p[x]; o[2*x + 1] = q[x]; } \
	else if(p) for(uint32_t x = 0; x < n; x++) o[2*x] = p[x]; \
	else for(uint32_t x = 0; x < n; x++) o[2*x + 1] = q[x]; \
} \
/* And back */ \
static void unweave_##T(const uint8_t *restrict s, uint8_t *restrict a, uint8_t *restrict b, uint32_t n){ \
	const T *restrict o = (const T *)s; T *restrict p = (T *)a, *restrict q = (T *)b; \
	if(p && q) for(uint32_t x = 0; x < n; x++){ p[x] = o[2*x]; q[x] = o[2*x + 1]; } \
	else if(p) for(uint32_t x = 0; x < n; x++) p[x] = o[2*x]; \
	else for(uint32_t x = 0; x < n; x++) q[x] = o[2*x + 1]; \
}
WEAVE(px1) WEAVE(px2) WEAVE(px4) WEAVE(px8) WEAVE(px16)

static void weave(uint32_t bpp, uint8_t *d, const uint8_t *a, const uint8_t *b, uint32_t n){
	switch(bpp){
	case 1: weave_px1(d, a, b, n); break;
	case 2: weave_px2(d, a, b, n); break;
	case 4: weave_px4(d, a, b, n); break;
	case 8: weave_px8(d, a, b, n); break;
	case 16: weave_px16(d, a, b, n); break;
	}
}

static void unweave(uint32_t bpp, const uint8_t *s, uint8_t *a, uint8_t *b, uint32_t n){
	switch(bpp){
	case 1: unweave_px1(s, a, b, n); break;
	case 2: unweave_px2(s, a, b, n); break;
	case 4: unweave_px4(s, a, b, n); break;
	case 8: unweave_px8(s, a, b, n); break;
	case 16: unweave_px16(s, a, b, n); break;
	}
}

/* ---- Pixel formats ---- */

static inline float as_float(uint32_t x){ union { uint32_t u; float f; } v = { x }; return v.f; }
static inline uint32_t as_bits(float x){ union { float f; uint32_t u; } v = { x }; return v.u; }

static inline float from_half(uint32_t h){
	const uint32_t m = h & 0x7FFF;
	const float f = m < 0x400 ? (float)m * 0x1p-24f : as_float((m << 13) + (m >= 0x7C00 ? 0x70000000u : 0x38000000u));
	return as_float(as_bits(f) | (h & 0x8000) << 16);
}
/* Rounded to nearest: adding a float of the right magnitude makes the hardware round to 10 bits */
static inline uint32_t to_half(float x){
	const uint32_t bits = as_bits(x), twice = bits << 1, e = twice & 0xFF000000u;
	const float scaled = as_float(bits & 0x7FFFFFFF) * 0x1p112f * 0x1p-110f;
	const uint32_t r = as_bits(as_float(((e < 0x71000000u ? 0x71000000u : e) >> 1) + 0x07800000u) + scaled);
	return (bits >> 16 & 0x8000) | (twice > 0xFF000000u ? 0x7E00 : (r >> 13 & 0x7C00) + (r & 0xFFF));
}

/* Unsigned fields: bits and position of r, g, b, a */
static const uint8_t FIELDS[4][8] = {
	{ 5, 11, 6, 5, 5, 0, 0, 0 }, { 4, 12, 4, 8, 4, 4, 4, 0 }, { 5, 11, 5, 6, 5, 1, 1, 0 }, { 10, 0, 10, 10, 10, 20, 2, 30 },
};

/* Unorm channels are kept as integers, as filtering is linear */
static void decode(uint32_t format, uint32_t bpp, const uint8_t *s, f4 *out){
	f4 v = { 0, 0, 0, 0 };
	const uint32_t word = bpp == 2 ? *(const px2 *)s : bpp == 4 ? *(const px4 *)s : 0;
	switch(format){
	case GM_FMT_UNORM8:  for(uint32_t c = 0; c < bpp; c++) v[c] = s[c]; break;
	case GM_FMT_FLOAT16: for(uint32_t c = 0; c < bpp / 2; c++) v[c] = from_half(((const px2 *)s)[c]); break;
	case GM_FMT_FLOAT32: for(uint32_t c = 0; c < bpp / 4; c++) v[c] = as_float(((const px4 *)s)[c]); break;
	case GM_FMT_R11F_G11F_B10F:
		v[0] = from_half((word & 0x7FF) << 4); v[1] = from_half((word >> 11 & 0x7FF) << 4); v[2] = from_half((word >> 22) << 5); break;
	case GM_FMT_RGB9_E5: {
		const float scale = as_float(((word >> 27) + 127 - 24) << 23);
		for(uint32_t c = 0; c < 3; c++) v[c] = (float)(word >> (9*c) & 511) * scale;
		break;
	}
	default: {
		const uint8_t *f = FIELDS[format == GM_FMT_RGB10_A2 ? 3 : format - GM_FMT_RGB565];
		for(uint32_t c = 0; c < 4; c++) v[c] = (float)(word >> f[2*c + 1] & ((1u << f[2*c]) - 1));
	}
	}
	*out = v;
}

static inline float clamp_to(float x, float top){ return x > 0 ? x < top ? x : top : 0; }

static void encode(uint32_t format, uint32_t bpp, uint8_t *d, f4 v){
	uint32_t word = 0;
	switch(format){
	case GM_FMT_UNORM8:  for(uint32_t c = 0; c < bpp; c++) d[c] = (uint8_t)(v[c] + .5f); return;
	case GM_FMT_FLOAT16: for(uint32_t c = 0; c < bpp / 2; c++) ((px2 *)d)[c] = (uint16_t)to_half(v[c]); return;
	case GM_FMT_FLOAT32: for(uint32_t c = 0; c < bpp / 4; c++) ((px4 *)d)[c] = as_bits(v[c]); return;
	case GM_FMT_R11F_G11F_B10F:
		word = (to_half(clamp_to(v[0], 65024)) + 8) >> 4 | (to_half(clamp_to(v[1], 65024)) + 8) >> 4 << 11 | (to_half(clamp_to(v[2], 64512)) + 16) >> 5 << 22;
		break;
	case GM_FMT_RGB9_E5: {
		/* The exponent e is the smallest one for which the largest channel is below 512 * 2^(e-24) after rounding */
		float top = 0;
		for(uint32_t c = 0; c < 3; c++){ v[c] = clamp_to(v[c], 65408); if(v[c] > top) top = v[c]; }
		int32_t e = (int32_t)(as_bits(top) >> 23) - 127 + 16;
		if(e < 0) e = 0;
		if((uint32_t)(top * as_float((uint32_t)(127 + 24 - e) << 23) + .5f) > 511) e++;
		for(uint32_t c = 0; c < 3; c++) word |= (uint32_t)(v[c] * as_float((uint32_t)(127 + 24 - e) << 23) + .5f) << (9*c);
		word |= (uint32_t)e << 27;
		break;
	}
	default: {
		const uint8_t *f = FIELDS[format == GM_FMT_RGB10_A2 ? 3 : format - GM_FMT_RGB565];
		for(uint32_t c = 0; c < 4; c++) word |= (uint32_t)(v[c] + .5f) << f[2*c + 1];
	}
	}
	if(bpp == 2) *(px2 *)d = (uint16_t)word; else *(px4 *)d = word;
}

AI void resize_px(uint8_t *restrict d, const uint8_t *restrict s, uint32_t n, uint32_t from, uint32_t to){
	for(uint32_t x = 0; x < n; x++, s += from, d += to)
		for(uint32_t k = 0; k < to; k++) d[k] = k < from ? s[k] : 0;
}

enum { KEEP, MULTIPLY, DIVIDE, TO_FLOAT };

/* Pixels of n_src 32-bit floats, or RGBA8 if n_src is 0, to a GM_FMT_* format */
static void to_format(uint8_t *d, const uint8_t *s, uint32_t n, uint32_t n_src, uint32_t format, uint32_t bpp){
	const uint8_t *f = FIELDS[format == GM_FMT_RGB10_A2 ? 3 : format >= GM_FMT_RGB565 && format <= GM_FMT_RGB5_A1 ? format - GM_FMT_RGB565 : 0];
	const int fields = format >= GM_FMT_RGB565 && format <= GM_FMT_RGB10_A2;
	for(uint32_t x = 0; x < n; x++, s += n_src ? 4 * n_src : 4, d += bpp){
		f4 v = { 0, 0, 0, 1 };
		if(n_src) for(uint32_t c = 0; c < n_src; c++) v[c] = as_float(((const px4 *)s)[c]);
		else for(uint32_t c = 0; c < 4; c++) v[c] = (float)s[c] * (1.f / 255);
		/* encode() takes unorm channels as integers */
		if(fields || format == GM_FMT_UNORM8) for(uint32_t c = 0; c < 4; c++) v[c] = clamp_to(v[c], 1) * (float)(fields ? (1u << f[2*c]) - 1 : 255);
		encode(format, bpp, d, v);
	}
}

/* n <= SPAN pixels of a row: RGBA8 colour multiplied or divided by alpha if asked, then resized */
static void convert(uint8_t *d, const uint8_t *s, uint32_t n, uint32_t from, uint32_t to, int alpha){
	uint8_t rgba[SPAN * 4];
	if(alpha == TO_FLOAT){
		for(uint32_t x = 0; x < n; x++, s += from, d += to)
			for(uint32_t k = 0; k < to / 4; k++) ((px4 *)d)[k] = k < from / 2 ? as_bits(from_half(((const px2 *)s)[k])) : 0;
		return;
	}
	if(alpha != KEEP){
		for(uint32_t x = 0; x < 4*n; x += 4){
			/* 4 opaque pixels stay the same */
			if(4*n - x >= 16 && (((const px4 *)(s + x))[0] & ((const px4 *)(s + x))[1] & ((const px4 *)(s + x))[2] & ((const px4 *)(s + x))[3]) >= 0xFF000000u){
				*(px16 *)(rgba + x) = *(const px16 *)(s + x);
				x += 12;
				continue;
			}
			uint32_t a = s[x + 3];
			if(alpha == DIVIDE) for(uint32_t k = 0; k < 3; k++) if(s[x + k] > a) a = s[x + k];
			for(uint32_t k = 0; k < 3; k++){
				const uint32_t c = s[x + k], t = c * a + 128, q = a ? (c * 255 + a / 2) / a : 0;
				rgba[x + k] = (uint8_t)(alpha == MULTIPLY ? (t + (t >> 8)) >> 8 : q < 255 ? q : 255);
			}
			rgba[x + 3] = (uint8_t)a;
		}
		s = rgba;
	}
	switch(from * 32 + to){
	case 3*32 + 4:   resize_px(d, s, n, 3, 4); break;
	case 6*32 + 8:   resize_px(d, s, n, 6, 8); break;
	case 12*32 + 16: resize_px(d, s, n, 12, 16); break;
	case 4*32 + 1:   resize_px(d, s, n, 4, 1); break;
	case 4*32 + 2:   resize_px(d, s, n, 4, 2); break;
	case 4*32 + 3:   resize_px(d, s, n, 4, 3); break;
	case 4*32 + 4:   resize_px(d, s, n, 4, 4); break;
	case 8*32 + 4:   resize_px(d, s, n, 8, 4); break;
	case 8*32 + 6:   resize_px(d, s, n, 8, 6); break;
	case 16*32 + 12: resize_px(d, s, n, 16, 12); break;
	default:         resize_px(d, s, n, from, to); break;
	}
}

/* Parts per layer, 0 if the box is empty or not inside the level. bpp is the texture's, lin_bpp that of the linear pixels */
static uint32_t box_bands(const gm_texture *t, uint32_t level, uint32_t bpp, uint32_t lin_bpp, const gm_box *b){
	if(level >= t->mips || !b->w || !b->h || !b->layers || !lin_bpp || lin_bpp > 16) return 0;
	if(!bpp || bpp > 16 || (bpp & (bpp - 1))) return 0;
	if((uint64_t)b->x + b->w > level_size(t->width, level) || (uint64_t)b->y + b->h > level_size(t->height, level)
		|| (uint64_t)b->layer + b->layers > t->layers) return 0;
	return bands((b->y + b->h + 1) / 2 - b->y / 2, band_rows(b->w));
}

/* One part of an upload, or of a readback if `read`: then lin is written and the texture isn't */
AI void box_part(const gm_texture *tex, uint32_t level, uint32_t bpp, uint32_t lin_bpp, const gm_box *box,
                 uint8_t *lin, int32_t lin_row, int32_t lin_layer, int alpha, uint32_t flags, uint32_t part, const int read){
	const uint32_t per_layer = box_bands(tex, level, bpp, lin_bpp, box), l = part / per_layer, per = band_rows(box->w);
	const uint32_t w = level_size(tex->width, level), h = level_size(tex->height, level), y1 = box->y + box->h;
	const uint32_t end = (y1 + 1) / 2;
	uint32_t q = box->y / 2 + part % per_layer * per;
	const uint32_t q1 = end - q > per ? q + per : end;
	uint8_t *layer = (uint8_t *)tex->mip[level] + (uintptr_t)GM_LEVEL_PIXELS(w, h) * (box->layer + l) * bpp;
	lin += (intptr_t)l * lin_layer;
	/* Uploads that change the format: 1 + GM_FMT_*, else 0 */
	const uint32_t to = read ? 0 : flags >> 8, floats = flags & GM_UPLOAD_FLOAT ? lin_bpp / 4 : 0;
	for(; q < q1; q++){
		uint8_t *t = layer + ((uintptr_t)2 * q * GM_STRIDE(w) + 2u * box->x) * bpp;
		/* The linear rows of this quad row, NULL if outside of the box */
		uint8_t *a = 2*q >= box->y ? lin + (intptr_t)(2*q - box->y) * lin_row : 0;
		uint8_t *b = 2*q + 1 < y1 ? lin + (intptr_t)(2*q + 1 - box->y) * lin_row : 0;
		if(lin_bpp == bpp && alpha == KEEP && !to){
			if(read) unweave(bpp, t, a, b, box->w); else weave(bpp, t, a, b, box->w);
			continue;
		}
		for(uint32_t x = 0; x < box->w; x += SPAN){
			uint8_t ta[SPAN * 16], tb[SPAN * 16];
			const uint32_t n = box->w - x < SPAN ? box->w - x : SPAN;
			uint8_t *at = t + (uintptr_t)2 * x * bpp;
			const uintptr_t o = (uintptr_t)x * lin_bpp;
			if(read){
				unweave(bpp, at, a ? ta : 0, b ? tb : 0, n);
				if(a) convert(a + o, ta, n, bpp, lin_bpp, alpha);
				if(b) convert(b + o, tb, n, bpp, lin_bpp, alpha);
			}else{
				uint8_t rgba[SPAN * 4];
				for(int k = 0; k < 2; k++){
					const uint8_t *s = k ? b : a;
					if(!s) continue;
					s += o;
					if(to && alpha != KEEP){ convert(rgba, s, n, 4, 4, alpha); s = rgba; }
					if(to) to_format(k ? tb : ta, s, n, floats, to - 1, bpp);
					else convert(k ? tb : ta, s, n, lin_bpp, bpp, alpha);
				}
				weave(bpp, at, a ? ta : 0, b ? tb : 0, n);
			}
		}
	}
}

static int format_ok(uint32_t format, uint32_t b);
static uint32_t upload_bands(const gm_upload *u){
	const uint32_t to = u->flags >> 8;
	/* Only formats with channels, from RGBA8 or 1 to 4 floats */
	if(to && (to - 1 > GM_FMT_RGB9_E5 || !format_ok(to - 1, u->dst_bpp) || (u->flags & GM_UPLOAD_FLOAT ? u->src_bpp % 4 != 0 : u->src_bpp != 4))) return 0;
	return box_bands(u->tex, u->level, u->dst_bpp, u->src_bpp, &u->box);
}
static void upload_part(const gm_upload *u, uint32_t part){
	const int alpha = (u->flags & (GM_UPLOAD_PREMULTIPLY | GM_UPLOAD_FLOAT)) == GM_UPLOAD_PREMULTIPLY && u->src_bpp == 4 ? MULTIPLY : KEEP;
	box_part(u->tex, u->level, u->dst_bpp, u->src_bpp, &u->box, (uint8_t *)u->src, u->src_row, u->src_layer, alpha, u->flags, part, 0);
}

static uint32_t read_bands(const gm_read *r){ return box_bands(r->tex, r->level, r->src_bpp, r->dst_bpp, &r->box); }
static void read_part(const gm_read *r, uint32_t part){
	const int alpha = (r->flags & GM_READ_FLOAT) && r->src_bpp >= 2 && r->src_bpp <= 8 && r->dst_bpp % 4 == 0 ? TO_FLOAT
		: (r->flags & GM_READ_UNPREMULTIPLY) && r->src_bpp == 4 ? DIVIDE : KEEP;
	box_part(r->tex, r->level, r->src_bpp, r->dst_bpp, &r->box, r->dst, r->dst_row, r->dst_layer, alpha, 0, part, 1);
}

/* ---- Mipmaps ---- */

/*
 * Texels of a level of size n that texel i of the next one covers, 2i onwards,
 * and their weights. If n is odd, each covers 2 + 1/(n/2) texels.
 */
static inline uint32_t taps(uint32_t n, uint32_t i, float *w){
	const uint32_t half = n / 2;
	if(n == 1){ w[0] = 1; return 1; }
	if(!(n & 1)){ w[0] = w[1] = .5f; return 2; }
	const float k = 1.f / (float)n;
	w[0] = (float)(half - i) * k; w[1] = (float)half * k; w[2] = (float)(i + 1) * k;
	return 3;
}

static uint32_t mip_bands(const gm_texture *t, uint32_t level){
	return bands((level_size(t->height, level) + 1) / 2, band_rows(level_size(t->width, level)));
}

static int format_ok(uint32_t format, uint32_t b){
	switch(format){
	case GM_FMT_UNORM8:  return b == 1 || b == 2 || b == 4;
	case GM_FMT_FLOAT16: return b == 2 || b == 4 || b == 8;
	case GM_FMT_FLOAT32: return b == 4 || b == 8 || b == 16;
	case GM_FMT_RGB565: case GM_FMT_RGBA4: case GM_FMT_RGB5_A1: return b == 2;
	case GM_FMT_RGB10_A2: case GM_FMT_R11F_G11F_B10F: case GM_FMT_RGB9_E5: case GM_FMT_DEPTH32F: return b == 4;
	case GM_FMT_DEPTH32F_STENCIL8: return b == 8;
	case GM_FMT_STENCIL8: return b == 1;
	default: return 0;
	}
}

static void mip_part(const gm_mipmaps *m, uint32_t level, uint32_t part){
	const gm_texture *t = m->tex;
	const uint32_t per_layer = mip_bands(t, level), l = part / per_layer, bpp = m->bpp, format = m->format;
	const uint32_t sw = level_size(t->width, level - 1), sh = level_size(t->height, level - 1);
	const uint32_t w = level_size(t->width, level), h = level_size(t->height, level), ss = GM_STRIDE(sw), ds = GM_STRIDE(w);
	const uint8_t *src = t->mip[level - 1] + (uintptr_t)GM_LEVEL_PIXELS(sw, sh) * l * bpp;
	uint8_t *dst = (uint8_t *)t->mip[level] + (uintptr_t)GM_LEVEL_PIXELS(w, h) * l * bpp;
	const uint32_t rows = 2 * band_rows(w), y0 = part % per_layer * rows, y1 = h - y0 > rows ? y0 + rows : h;
	const int box = format == GM_FMT_UNORM8 && !(sw & 1) && !(sh & 1);
	for(uint32_t y = y0; y < y1; y++){
		uint8_t *d = dst + ((uintptr_t)(y & ~1u) * ds + (y & 1)) * bpp;
		if(box){
			/* The 4 texels are a quad, so next to each other in memory */
			const uint8_t *q = src + (uintptr_t)2 * y * ss * bpp;
			if(bpp == 4) for(uint32_t x = 0; x < w; x++, q += 16, d += 8){
				const px4 *p = (const px4 *)q;
				const uint32_t M = 0x00FF00FFu, two = 0x00020002u;
				const uint32_t rb = (p[0] & M) + (p[1] & M) + (p[2] & M) + (p[3] & M) + two;
				const uint32_t ga = (p[0] >> 8 & M) + (p[1] >> 8 & M) + (p[2] >> 8 & M) + (p[3] >> 8 & M) + two;
				*(px4 *)d = (rb >> 2 & M) | (ga >> 2 & M) << 8;
			}
			else for(uint32_t x = 0; x < w; x++, q += 4*bpp, d += 2*bpp)
				for(uint32_t c = 0; c < bpp; c++) d[c] = (uint8_t)((q[c] + q[bpp + c] + q[2*bpp + c] + q[3*bpp + c] + 2) >> 2);
			continue;
		}
		float wy[3];
		const uint32_t ny = taps(sh, y, wy);
		for(uint32_t x0 = 0; x0 < w; x0 += SPAN){
			const uint32_t n = w - x0 < SPAN ? w - x0 : SPAN;
			const uint32_t cols = sw == 1 ? 1 : 2*n + (sw & 1);
			f4 sum[2*SPAN + 1], texel;
			for(uint32_t j = 0; j < ny; j++){
				const uint32_t sy = 2*y + j;
				const uint8_t *s = src + ((uintptr_t)(sy & ~1u) * ss + (sy & 1) + (uintptr_t)4 * x0) * bpp;
				for(uint32_t i = 0; i < cols; i++, s += 2*bpp){
					decode(format, bpp, s, &texel);
					sum[i] = j ? sum[i] + texel * wy[j] : texel * wy[0];
				}
			}
			for(uint32_t i = 0; i < n; i++, d += 2*bpp){
				float wx[3];
				const uint32_t nx = taps(sw, x0 + i, wx);
				f4 v = sum[2*i] * wx[0];
				for(uint32_t k = 1; k < nx; k++) v += sum[2*i + k] * wx[k];
				encode(format, bpp, d, v);
			}
		}
	}
}

/* ---- Clears ---- */

/* Two pixels next to each other in memory (rows 2q and 2q+1) repeated over 32 bytes, and the bits of them to write */
typedef struct { _Alignas(16) uint8_t value[32], mask[32]; } pattern;

/* Returns 0 if there is nothing to write */
static int clear_pattern(const gm_clear *c, uint32_t format, uint32_t bpp, pattern *p){
	_Alignas(16) uint8_t value[16] = { 0 }, mask[16] = { 0 };
	const uint32_t channels = c->mask & 15;
	if(format >= GM_FMT_DEPTH32F){
		if(format != GM_FMT_STENCIL8 && (c->mask & GM_CLEAR_DEPTH)){ *(px4 *)value = as_bits(c->depth); *(px4 *)mask = ~0u; }
		if(format != GM_FMT_DEPTH32F && (c->mask & GM_CLEAR_STENCIL)) mask[format == GM_FMT_STENCIL8 ? 0 : 4] = 0xFF;
	}else{
		f4 v = { c->color[0], c->color[1], c->color[2], c->color[3] };
		uint32_t bits = 0;
		if(format <= GM_FMT_FLOAT32){
			const uint32_t size = 1u << format, n = bpp >> format;
			for(uint32_t k = 0; k < bpp; k++) if(k / size < n && (channels >> k / size & 1)) mask[k] = 0xFF;
			if(format == GM_FMT_UNORM8) for(uint32_t k = 0; k < 4; k++) v[k] = clamp_to(v[k], 1) * 255;
		}else{
			if(format == GM_FMT_R11F_G11F_B10F) bits = (channels & 1 ? 0x7FFu : 0) | (channels & 2 ? 0x7FFu << 11 : 0) | (channels & 4 ? 0x3FFu << 22 : 0);
			else if(format == GM_FMT_RGB9_E5) bits = channels & 7 ? ~0u : 0; /* the channels share an exponent */
			else{
				const uint8_t *f = FIELDS[format == GM_FMT_RGB10_A2 ? 3 : format - GM_FMT_RGB565];
				for(uint32_t k = 0; k < 4; k++){
					const uint32_t top = (1u << f[2*k]) - 1;
					v[k] = clamp_to(v[k], 1) * (float)top;
					if(channels >> k & 1) bits |= top << f[2*k + 1];
				}
			}
			if(bpp == 2) *(px2 *)mask = (uint16_t)bits; else *(px4 *)mask = bits;
		}
		encode(format, bpp, value, v);
	}
	uint32_t any = 0;
	for(uint32_t k = 0; k < 32; k++){
		p->mask[k] = mask[k % bpp];
		p->value[k] = value[k % bpp] & p->mask[k];
		any |= p->mask[k];
	}
	return any != 0;
}

static void fill(uint8_t *d, uint32_t bytes, const pattern *p){
	typedef uint32_t v4 __attribute__((vector_size(16), aligned(1), may_alias));
	const v4 v0 = *(const v4 *)p->value, v1 = *(const v4 *)(p->value + 16), m0 = *(const v4 *)p->mask, m1 = *(const v4 *)(p->mask + 16);
	uint32_t i = 0;
	int full = 1;
	for(uint32_t k = 0; k < 32; k++) full &= p->mask[k] == 0xFF;
	if(full) for(; bytes - i >= 32; i += 32){ *(v4 *)(d + i) = v0; *(v4 *)(d + i + 16) = v1; }
	else for(; bytes - i >= 32; i += 32){
		*(v4 *)(d + i) = (*(v4 *)(d + i) & ~m0) | v0;
		*(v4 *)(d + i + 16) = (*(v4 *)(d + i + 16) & ~m1) | v1;
	}
	for(; i < bytes; i++) d[i] = (uint8_t)((d[i] & ~p->mask[i % 32]) | p->value[i % 32]);
}

/* Parts for slot k, which clears the area w x h */
static uint32_t clear_bands(const gm_clear *c, uint32_t k, uint32_t w, uint32_t h){
	return c->target->att[k].base && format_ok(c->slot[k].format, c->slot[k].bpp) ? bands((h + 1) / 2, band_rows(w)) : 0;
}
static uint32_t clear_slots(const gm_clear *c){ return c->target->n < GM_MAX_TARGETS ? c->target->n : GM_MAX_TARGETS; }
static uint32_t clear_parts(const gm_clear *c){
	uint32_t w, h, n = 0;
	if(!gm_target_area(c->target, &w, &h)) return 0;
	for(uint32_t k = 0; k < clear_slots(c); k++) n += clear_bands(c, k, w, h);
	return n;
}

static void clear_part(const gm_clear *c, uint32_t part){
	uint32_t w, h, k = 0;
	pattern p;
	gm_target_area(c->target, &w, &h);
	for(uint32_t n; part >= (n = clear_bands(c, k, w, h)); k++) part -= n;
	const uint32_t bpp = c->slot[k].bpp, per = band_rows(w), rows = (h + 1) / 2;
	const gm_attachment *att = &c->target->att[k];
	if(!clear_pattern(c, c->slot[k].format, bpp, &p)) return;
	for(uint32_t q = part * per, i = 0; i < per && q < rows; i++, q++){
		/* Only the even row: the other one is outside of the area */
		if(2*q + 1 >= h) for(uint32_t b = 0; b < 32; b++) if(b / bpp & 1) p.mask[b] = p.value[b] = 0;
		fill(att->base + (uintptr_t)2 * q * GM_STRIDE(att->width) * bpp, 2 * w * bpp, &p);
	}
}

/* ---- Passes ---- */

/* The tiles that the viewport touches. Returns how many there are */
static uint32_t pass_tiles(const gm_pass *p, uint32_t *tx, uint32_t *ty, uint32_t *columns){
	const gm_target *t = p->target;
	uint32_t w, h;
	if(!p->n_draws || !gm_target_area(t, &w, &h)) return 0;
	int64_t x0 = 0, y0 = 0, x1 = w, y1 = h;
	if(t->vw){
		const int64_t vx1 = (int64_t)t->vx + t->vw, vy1 = (int64_t)t->vy + t->vh;
		if(t->vx > 0) x0 = t->vx; if(t->vy > 0) y0 = t->vy;
		if(vx1 < x1) x1 = vx1; if(vy1 < y1) y1 = vy1;
	}
	if(x0 >= x1 || y0 >= y1) return 0;
	*tx = (uint32_t)x0 / GM_TILE; *ty = (uint32_t)y0 / GM_TILE;
	*columns = ((uint32_t)x1 + GM_TILE - 1) / GM_TILE - *tx;
	return *columns * (((uint32_t)y1 + GM_TILE - 1) / GM_TILE - *ty);
}

/* ---- Lists ---- */

/* Waits until *p >= value, asleep. It's only notified when a whole phase is done, so it wakes at most once per phase,
 * and goes back to sleep if *p changed before the wait but is still too small. With a single worker, which does every
 * part itself, it never waits: atomic.wait would trap on memory that isn't shared */
static void wait_for(uint32_t *p, uint32_t value){
	for(uint32_t seen; (seen = __atomic_load_n(p, __ATOMIC_SEQ_CST)) < value;){
#ifdef __wasm_atomics__
		__builtin_wasm_memory_atomic_wait32((int *)p, (int)seen, -1);
#endif
	}
}

/* Runs the parts [from, to) of a command that this worker gets, after all before `from` are done */
#define PARTS(cmd, part, from, to, run) do { \
	for(; part < (to); part = __atomic_fetch_add(&(cmd)->next, 1, __ATOMIC_SEQ_CST)){ \
		wait_for(&(cmd)->done, from); \
		run; \
		if(__atomic_add_fetch(&(cmd)->done, 1, __ATOMIC_SEQ_CST) == (to)) wake(&(cmd)->done); \
	} \
} while(0)
static inline void wake(uint32_t *p){
#ifdef __wasm_atomics__
	__builtin_wasm_memory_atomic_notify((int *)p, ~0u);
#else
	(void)p;
#endif
}

void gm_run(gm_cmd *cmds, uint32_t n){
	for(gm_cmd *cmd = cmds; cmd < cmds + n; cmd++){
		uint32_t part = __atomic_fetch_add(&cmd->next, 1, __ATOMIC_SEQ_CST), total = 0;
		switch(cmd->kind){
		case GM_CMD_PASS: {
			const gm_pass *p = cmd->pass;
			uint32_t tx = 0, ty = 0, columns = 1, blocks = 0;
			const uint32_t tiles = pass_tiles(p, &tx, &ty, &columns);
			if(p->bins && tiles){
				/* Each tile needs all blocks */
				uint64_t sprites = 0;
				for(uint32_t i = 0; i < p->n_draws; i++) sprites += p->draws[i].count;
				blocks = (uint32_t)((sprites + GM_BIN_SPRITES - 1) / GM_BIN_SPRITES);
				PARTS(cmd, part, 0, blocks, gm_bin_block(p->target, p->draws, p->n_draws, p->bins, part));
				total = blocks + tiles;
				PARTS(cmd, part, blocks, total, gm_raster_bins(p->target, (tx + (part - blocks) % columns) * GM_TILE, (ty + (part - blocks) / columns) * GM_TILE, p->draws, p->n_draws, p->bins, blocks));
				break;
			}
			total = tiles;
			PARTS(cmd, part, 0, total, gm_raster_tile(p->target, (tx + part % columns) * GM_TILE, (ty + part / columns) * GM_TILE, p->draws, p->n_draws));
			break;
		}
		case GM_CMD_UPLOAD:
			total = upload_bands(cmd->upload) * cmd->upload->box.layers;
			PARTS(cmd, part, 0, total, upload_part(cmd->upload, part));
			break;
		case GM_CMD_READ:
			total = read_bands(cmd->read) * cmd->read->box.layers;
			PARTS(cmd, part, 0, total, read_part(cmd->read, part));
			break;
		case GM_CMD_CLEAR:
			total = clear_parts(cmd->clear);
			PARTS(cmd, part, 0, total, clear_part(cmd->clear, part));
			break;
		case GM_CMD_MIPMAPS: {
			/* Each level is a phase, which needs the one before */
			const gm_texture *t = cmd->mipmaps->tex;
			if(cmd->mipmaps->format > GM_FMT_RGB9_E5 || !format_ok(cmd->mipmaps->format, cmd->mipmaps->bpp)) break;
			for(uint32_t level = 1; level < t->mips; level++){
				const uint32_t from = total;
				total += mip_bands(t, level) * t->layers;
				PARTS(cmd, part, from, total, mip_part(cmd->mipmaps, level, part - from));
			}
			break;
		}
		}
		wait_for(&cmd->done, total);
	}
}

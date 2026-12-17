/* Native sanity checks for gm_raster: cc -O2 -I../glerse/src sanity.c ../tileshader/gm_raster.c -lm */
#include "gm_raster.h"
#include <stdio.h>
#include <math.h>
#include <string.h>
#include <stdlib.h>
#define W 70
#define H 66
static unsigned char cnt[W*H];
static double maxerr, N[3][3], Ni[3][3]; /* sprite tests: (1,u,v) -> pixel-homogeneous (x,y,w) */
static int check_uv;
static uint8_t dummy[4];
static gm_target one_target(void){ gm_target t; memset(&t,0,sizeof t); t.n=1; t.att[0]=(gm_attachment){dummy,W,H}; return t; }
static unsigned bad_frag;

static void inv3(double m[3][3], double r[3][3]){
	double d = m[0][0]*(m[1][1]*m[2][2]-m[1][2]*m[2][1]) - m[0][1]*(m[1][0]*m[2][2]-m[1][2]*m[2][0]) + m[0][2]*(m[1][0]*m[2][1]-m[1][1]*m[2][0]);
	for(int i=0;i<3;i++)for(int j=0;j<3;j++){
		int a=(j+1)%3,b=(j+2)%3,c=(i+1)%3,e=(i+2)%3;
		r[i][j]=(m[a][c]*m[b][e]-m[a][e]*m[b][c])/d;
	}
}
/* analytic: returns 1 and u,v if pixel centre maps to the sprite plane in front of the camera */
static int analytic(double X, double Y, double *u, double *v){
	double q0=Ni[0][0]*X+Ni[0][1]*Y+Ni[0][2], q1=Ni[1][0]*X+Ni[1][1]*Y+Ni[1][2], q2=Ni[2][0]*X+Ni[2][1]*Y+Ni[2][2];
	*u=q1/q0; *v=q2/q0; return q0>0;
}
static void pipe(const gm_tile *tile, const gm_mask *m, const gm_frag *f){
	for(unsigned y=0;y<32;y++)for(unsigned x=0;x<32;x++){
		if(!(m->fine[y>>1]>>(2*x+(y&1))&1)) continue;
		unsigned X=tile->x+x, Y=tile->y+y;
		if(X>=W||Y>=H){printf("OOB %u %u\n",X,Y);continue;}
		cnt[Y*W+X]++;
		double iw=f->inv_w.v+f->inv_w.dx*x+f->inv_w.dy*y;
		if(!(iw>0) || !isfinite(iw)) bad_frag++;
		if(!check_uv) continue;
		double pu=f->planes[0].v+f->planes[0].dx*x+f->planes[0].dy*y;
		double pv=f->planes[1].v+f->planes[1].dx*x+f->planes[1].dy*y;
		if(f->perspective){ pu/=iw; pv/=iw; }
		double u,v; analytic(X+.5,Y+.5,&u,&v);
		double e=fmax(fabs(u-pu),fabs(v-pv)); if(e>maxerr)maxerr=e;
	}
}
static void raster(const float *mat, unsigned nf, const gm_geometry *g){
	memset(cnt,0,sizeof cnt); maxerr=0; bad_frag=0;
	gm_draw dr={(const uint8_t*)mat,1,nf*4,0,nf,g,pipe,0,0};
	gm_target t=one_target();
	for(unsigned ty=0;ty<H;ty+=32)for(unsigned tx=0;tx<W;tx+=32) gm_raster_tile(&t,tx,ty,&dr,1);
}

static const float sq[]={0,0, 1,0, 0,1, 1,1};
/* 2D sprite, 6 floats (e a c / f b d) or 9 floats (3 rows of const,u,v) */
static void sprite(const float *mat, unsigned nf, unsigned flags, const char *name){
	for(int r=0;r<3;r++)for(int k=0;k<3;k++) N[r][k] = r<2 ? mat[r*3+k]*(r?H:W) : (nf==9 ? mat[6+k] : k==0);
	inv3(N,Ni);
	gm_geometry g={sq,2,0,4,2,GM_TRIANGLE_STRIP,0,0,flags,{0,0,0},{1,1,0}};
	check_uv=1; raster(mat,nf,&g);
	unsigned dbl=0,tot=0,miss=0,extra=0; const double eps=2e-3;
	for(unsigned Y=0;Y<H;Y++)for(unsigned X=0;X<W;X++){
		double u,v; int front=analytic(X+.5,Y+.5,&u,&v);
		int in=front&&u>eps&&u<1-eps&&v>eps&&v<1-eps, out=!front||u<-eps||u>1+eps||v<-eps||v>1+eps;
		unsigned c=cnt[Y*W+X]; if(c>1)dbl++; tot+=c; if(in&&!c)miss++; if(out&&c)extra++;
	}
	printf("%-34s covered=%4u double=%u miss=%u extra=%u badw=%u maxPlaneErr=%.1e\n",name,tot,dbl,miss,extra,bad_frag,maxerr);
}

/* Cube, 12 triangles, consistently wound */
static float cube[36*3];
static void make_cube(void){
	static const int f[6][4]={{0,1,3,2},{4,6,7,5},{0,4,5,1},{2,3,7,6},{0,2,6,4},{1,5,7,3}};
	int n=0;
	for(int i=0;i<6;i++){ int q[6]={f[i][0],f[i][1],f[i][2],f[i][0],f[i][2],f[i][3]};
		for(int k=0;k<6;k++){ int c=q[k]; cube[n++]=c&1?1:-1; cube[n++]=c&2?1:-1; cube[n++]=c&4?1:-1; } }
}
static unsigned snap_cnt[3][W*H];
static void cube_test(const float *mat, unsigned nf, int closed, const char *name){
	check_uv=0;
	for(int m=0;m<3;m++){
		gm_geometry g={cube,3,0,36,3,GM_TRIANGLES|(m==1?GM_CW_ONLY:m==2?GM_CCW_ONLY:0),0,0,0,{-1,-1,-1},{1,1,1}};
		raster(mat,nf,&g); for(int i=0;i<W*H;i++) snap_cnt[m][i]=cnt[i];
	}
	unsigned tot=0,odd=0,over=0,split=0;
	for(int i=0;i<W*H;i++){
		unsigned a=snap_cnt[0][i],b=snap_cnt[1][i],c=snap_cnt[2][i]; tot+=a;
		if(a!=b+c) split++;            /* culling must partition the faces */
		if(closed && a!=0 && a!=2) odd++; /* closed convex mesh: each pixel twice (front+back) */
		if(b>1||c>1) over++;           /* front (or back) faces of a convex mesh never overlap */
	}
	printf("%-34s covered=%4u notTwice=%u overlapFront/Back=%u cullMismatch=%u badw=%u\n",name,tot,odd,over,split,bad_frag);
}


/* ---- lines and points ---- */
static double LA[2], LB[2]; /* local endpoints of the current line, for the perspective check */
static double line_err; static unsigned line_far;
static void pipe_line(const gm_tile *tile, const gm_mask *m, const gm_frag *f){
	for(unsigned y=0;y<32;y++)for(unsigned x=0;x<32;x++){
		if(!(m->fine[y>>1]>>(2*x+(y&1))&1)) continue;
		unsigned X=tile->x+x, Y=tile->y+y;
		if(X>=W||Y>=H){printf("OOB\n");continue;}
		cnt[Y*W+X]++;
		double iw=f->inv_w.v+f->inv_w.dx*x+f->inv_w.dy*y;
		if(!(iw>0)) bad_frag++;
		double u=f->planes[0].v+f->planes[0].dx*x+f->planes[0].dy*y, v=f->planes[1].v+f->planes[1].dx*x+f->planes[1].dy*y;
		if(f->perspective){u/=iw;v/=iw;}
		/* (u,v) must lie on the local segment ... */
		double ex=LB[0]-LA[0], ey=LB[1]-LA[1], cr=fabs((u-LA[0])*ey-(v-LA[1])*ex)/sqrt(ex*ex+ey*ey);
		if(cr>line_err) line_err=cr;
		/* ... and project back to within ~0.75 px of the fragment centre (perspective-correct t) */
		double hx=N[0][0]+N[0][1]*u+N[0][2]*v, hy=N[1][0]+N[1][1]*u+N[1][2]*v, hw=N[2][0]+N[2][1]*u+N[2][2]*v;
		double d=hypot(hx/hw-(X+.5), hy/hw-(Y+.5)); if(d>0.75) line_far++;
	}
}
static void set_N(const float *mat, unsigned nf){
	for(int r=0;r<3;r++)for(int k=0;k<3;k++) N[r][k] = r<2 ? mat[r*3+k]*(r?H:W) : (nf==9 ? mat[6+k] : k==0);
	inv3(N,Ni);
}
static unsigned run_prims(const float *verts, unsigned nv, unsigned type, const float *mat, unsigned nf, gm_pipeline p){
	memset(cnt,0,sizeof cnt); bad_frag=0; line_err=0; line_far=0;
	gm_geometry g={verts,2,0,nv,2,type,0,0,0,{-1e9f,-1e9f,0},{1e9f,1e9f,0}};
	gm_draw dr={(const uint8_t*)mat,1,nf*4,0,nf,&g,p,0,0};
	gm_target t=one_target();
	for(unsigned ty=0;ty<H;ty+=32)for(unsigned tx=0;tx<W;tx+=32) gm_raster_tile(&t,tx,ty,&dr,1);
	unsigned tot=0,dbl=0; for(int i=0;i<W*H;i++){tot+=cnt[i]; dbl+=cnt[i]>1;}
	return tot | dbl<<16;
}
/* reference: diamond-exit by brute force over every pixel, positions computed as the rasteriser does */
static unsigned ref_line(double ax,double ay,double bx,double by,unsigned char *out){
	const double sw=(double)(1.f/W)*W, sh=(double)(1.f/H)*H; ax*=sw; bx*=sw; ay*=sh; by*=sh;
	double dx=bx-ax,dy=by-ay; unsigned n=0;
	for(int Y=0;Y<H;Y++)for(int X=0;X<W;X++){ double cx=X+.5,cy=Y+.5;
		double best=fabs(ax-cx)+fabs(ay-cy); double ts[3]={1,dx?(cx-ax)/dx:1,dy?(cy-ay)/dy:1};
		for(int k=0;k<3;k++){double t=ts[k]<0?0:ts[k]>1?1:ts[k]; double d=fabs(ax+t*dx-cx)+fabs(ay+t*dy-cy); if(d<best)best=d;}
		if(best<.5 && !(fabs(bx-cx)+fabs(by-cy)<.5)){ out[Y*W+X]++; n++; } }
	return n;
}
static void lines_and_points(void){
	const float pix[6]={0,1.f/W,0, 0,0,1.f/H}; /* local units = pixels */
	set_N(pix,6);
	const float h[4]={10.2f,5.7f, 40.2f,5.7f};
	unsigned r=run_prims(h,2,GM_LINES,pix,6,pipe_line);
	int rowok=1; for(int x=0;x<W;x++) if(cnt[5*W+x]!=(x>=10&&x<40)) rowok=0;
	printf("%-34s covered=%u double=%u exactPixels=%s\n","line horizontal",r&0xFFFF,r>>16,rowok?"yes":"NO");

	const float sqv[8]={5.5f,5.5f, 60.5f,5.5f, 60.5f,60.5f, 5.5f,60.5f};
	r=run_prims(sqv,4,GM_LINE_LOOP,pix,6,pipe_line);
	int per=1; for(int y=0;y<H;y++)for(int x=0;x<W;x++){ int on=(x>=5&&x<=60&&y>=5&&y<=60)&&(x==5||x==60||y==5||y==60); if(cnt[y*W+x]!=on) per=0; }
	printf("%-34s covered=%u double=%u exactPerimeter=%s\n","line loop square",r&0xFFFF,r>>16,per?"yes":"NO");

	/* random single segments (incl. off-target ends) vs the untiled reference */
	unsigned seed=12345, bad=0, gaps=0; static unsigned char ref[W*H];
	for(int it=0;it<2000;it++){
		float v[4]; for(int k=0;k<4;k++){ seed=seed*1103515245u+12345u; v[k]=((seed>>8)%20000)/100.f-30.f; }
		run_prims(v,2,GM_LINES,pix,6,pipe_line);
		memset(ref,0,sizeof ref); ref_line(v[0],v[1],v[2],v[3],ref);
		for(int i=0;i<W*H;i++) if(cnt[i]!=ref[i]){bad++;break;}
		/* 8-connected along the major axis (inside the target) */
		int xm=fabs(v[2]-v[0])>=fabs(v[3]-v[1]); long prev=-99999;
		for(int i=0;i<(xm?W:H);i++){ long j=-1; for(int k=0;k<(xm?H:W);k++) if(cnt[xm?k*W+i:i*W+k]) j=k;
			if(j<0){prev=-99999;continue;} if(prev!=-99999&&labs(j-prev)>1) gaps++; prev=j; }
	}
	printf("%-34s mismatches=%u gaps=%u (2000 segments)\n","line random vs reference",bad,gaps);

	/* strip: shared vertices drawn once */
	const float zz[10]={3.3f,3.3f, 30.7f,50.1f, 50.2f,8.9f, 66.6f,60.2f, 12.f,62.f};
	r=run_prims(zz,5,GM_LINE_STRIP,pix,6,pipe_line);
	unsigned expect=0; memset(ref,0,sizeof ref);
	for(int s=0;s<4;s++) expect+=ref_line(zz[2*s],zz[2*s+1],zz[2*s+2],zz[2*s+3],ref);
	int same=1; for(int i=0;i<W*H;i++) if(cnt[i]!=ref[i]) same=0;
	printf("%-34s covered=%u expected=%u double=%u matchesReference=%s\n","line strip",r&0xFFFF,expect,r>>16,same?"yes":"NO");

	/* perspective line partly behind the camera: w = .5 - 1.5v */
	const float p2[9]={.25f,.3f,-.6f, .2f,.1f,.0f, .5f,.1f,-1.5f};
	set_N(p2,9);
	const float pl[4]={0.05f,0.0f, 0.9f,0.95f}; LA[0]=pl[0];LA[1]=pl[1];LB[0]=pl[2];LB[1]=pl[3];
	r=run_prims(pl,2,GM_LINES,p2,9,pipe_line);
	printf("%-34s covered=%u badw=%u offLine=%.1e farFromPixel=%u\n","line persp behind camera",r&0xFFFF,bad_frag,line_err,line_far);
	const float pf[9]={.1f,.7f,.2f, .1f,.1f,.6f, 1,.8f,.3f}; set_N(pf,9);
	const float pl2[4]={0.0f,0.1f, 1.0f,0.8f}; LA[0]=pl2[0];LA[1]=pl2[1];LB[0]=pl2[2];LB[1]=pl2[3];
	r=run_prims(pl2,2,GM_LINES,pf,9,pipe_line);
	printf("%-34s covered=%u badw=%u offLine=%.1e farFromPixel=%u\n","line persp in front",r&0xFFFF,bad_frag,line_err,line_far);

	/* points: the containing pixel, raw attributes; behind-camera points dropped */
	set_N(pix,6);
	float pts[200]; unsigned want=0; static unsigned char rp[W*H]; memset(rp,0,sizeof rp);
	for(int i=0;i<100;i++){ seed=seed*1103515245u+12345u; pts[2*i]=((seed>>8)%9000)/100.f-10.f; seed=seed*1103515245u+12345u; pts[2*i+1]=((seed>>8)%9000)/100.f-10.f;
		if(pts[2*i]>=0&&pts[2*i]<W&&pts[2*i+1]>=0&&pts[2*i+1]<H){want++; rp[(int)pts[2*i+1]*W+(int)pts[2*i]]++;} }
	r=run_prims(pts,100,GM_POINTS,pix,6,pipe_line);
	same=1; for(int i=0;i<W*H;i++) if(cnt[i]!=rp[i]) same=0;
	printf("%-34s covered=%u expected=%u exactPixels=%s\n","points",r&0xFFFF,want,same?"yes":"NO");
	const float behind[9]={.5f,0,0, .5f,0,0, -1,0,0};
	r=run_prims(pts,100,GM_POINTS,behind,9,pipe_line);
	printf("%-34s covered=%u (expect 0)\n","points behind camera",r&0xFFFF);
}

/* ---- MRT + viewport ---- */
#define W0 70
#define H0 66
#define W1 50
#define H1 40
static uint32_t rt0[W0*H0]; static uint16_t rt1[W1*H1]; static uint32_t depth[W0*H0];
static unsigned calls;
/* "compiled" for: slot 0 RGBA8 (4 B), slot 1 empty, slot 2 R16 (2 B), slot 3 depth32 (4 B) */
static void pipe_mrt(const gm_tile *t, const gm_mask *m, const gm_frag *f){
	(void)f; calls++;
	if(t->base[1]) printf("empty slot has a base!\n");
	for(unsigned qy=0;qy<16;qy++) for(unsigned qx=0;qx<16;qx++){
		unsigned nib=m->fine[qy]>>(4*qx)&15; if(!nib) continue;
		uint32_t *c0=(uint32_t*)(t->base[0]+(t->pix[0]+qy*t->row[0]+4*qx)*4);
		uint16_t *c2=(uint16_t*)(t->base[2]+(t->pix[2]+qy*t->row[2]+4*qx)*2);
		uint32_t *d3=(uint32_t*)(t->base[3]+(t->pix[3]+qy*t->row[3]+4*qx)*4);
		for(unsigned L=0;L<4;L++) if(nib>>L&1){
			unsigned X=t->x+2*qx+(L>>1), Y=t->y+2*qy+(L&1);
			c0[L]+=1; c2[L]=(uint16_t)(X*64+Y); d3[L]=X<<16|Y;
		}
	}
}
static unsigned saw(unsigned x,unsigned y,unsigned w){ return (y&~1u)*w+(x<<1|(y&1)); }
static void mrt_test(void){
	memset(rt0,0,sizeof rt0); memset(rt1,0,sizeof rt1); memset(depth,0,sizeof depth); calls=0;
	const float full[6]={-1,3,0, -1,0,3}; /* covers the whole surface */
	gm_geometry g={sq,2,0,4,2,GM_TRIANGLE_STRIP,0,0,GM_GEO_DISJOINT,{0,0,0},{1,1,0}};
	gm_draw dr={(const uint8_t*)full,1,24,0,6,&g,pipe_mrt,0,0};
	gm_target t; memset(&t,0,sizeof t); t.n=4;
	t.att[0]=(gm_attachment){(uint8_t*)rt0,W0,H0}; t.att[1]=(gm_attachment){0,10,10}; /* empty: ignored for the area */
	t.att[2]=(gm_attachment){(uint8_t*)rt1,W1,H1}; t.att[3]=(gm_attachment){(uint8_t*)depth,W0,H0};
	for(unsigned ty=0;ty<H0;ty+=32)for(unsigned tx=0;tx<W0;tx+=32) gm_raster_tile(&t,tx,ty,&dr,1);
	unsigned bad=0,n=0;
	for(unsigned y=0;y<H0;y++)for(unsigned x=0;x<W0;x++){
		int in=x<W1&&y<H1; unsigned v0=rt0[saw(x,y,W0)], d=depth[saw(x,y,W0)];
		if(v0!=(unsigned)in) bad++;
		if(in){ n++; if(rt1[saw(x,y,W1)]!=(uint16_t)(x*64+y)) bad++; if(d!=(x<<16|y)) bad++; }
		else if(d) bad++;
	}
	printf("%-34s pixels=%u (expect %u) wrongWrites=%u calls=%u\n","MRT, sizes 70x66/50x40 + depth",n,W1*H1,bad,calls);

	/* viewport (10,8,30,20): a sprite covering surface (0,0)-(.5,.5) lands on pixels 10..24 x 8..17,
	   and one covering everything is cut to the viewport */
	memset(rt0,0,sizeof rt0); calls=0;
	t.n=1; t.vx=10; t.vy=8; t.vw=30; t.vh=20;
	const float quarter[6]={0,.5f,0, 0,0,.5f};
	float both[12]; memcpy(both,quarter,24); memcpy(both+6,full,24);
	gm_draw d2={(const uint8_t*)both,2,24,0,6,&g,pipe_mrt,0,0};
	/* slot 2/3 must exist for pipe_mrt: reuse slot 0 memory layout with the same width */
	t.n=4; t.att[2]=(gm_attachment){(uint8_t*)rt1,W1,H1}; t.att[3]=(gm_attachment){(uint8_t*)depth,W0,H0};
	for(unsigned ty=0;ty<H0;ty+=32)for(unsigned tx=0;tx<W0;tx+=32) gm_raster_tile(&t,tx,ty,&d2,1);
	bad=0;
	for(unsigned y=0;y<H0;y++)for(unsigned x=0;x<W0;x++){
		unsigned expect=(x>=10&&x<40&&y>=8&&y<28)+(x>=10&&x<25&&y>=8&&y<18);
		if(rt0[saw(x,y,W0)]!=expect) bad++;
	}
	printf("%-34s wrongPixels=%u\n","viewport (10,8,30,20)",bad);
}

/* ---- stencil ---- */
static void stencil_helpers(void){
	unsigned seed=777, bad=0;
	for(uint32_t state=0; state<128; state++) for(int it=0; it<2000; it++){
		seed=seed*1103515245u+12345u; uint32_t st=seed^(seed<<13);
		seed=seed*1103515245u+12345u; uint32_t nib=seed>>28;
		const uint32_t lanes=gm_lane_bytes(nib), bit=state>>4&7;
		uint32_t pass=gm_stencil_test(st,state), out=gm_stencil_write(st,state,lanes), rp=0, ro=st;
		for(int L=0;L<4;L++){
			uint32_t b=st>>(8*L)&255, on=b>>bit&1, ok=1;
			if(state&GM_ST_IF_SET) ok&=on; if(state&GM_ST_IF_UNSET) ok&=!on;
			if(ok) rp|=255u<<(8*L);
			if(nib>>L&1){ uint32_t nb=b;
				switch(state&GM_ST_OPS){case GM_ST_SET: nb|=1u<<bit; break; case GM_ST_UNSET: nb&=~(1u<<bit); break; case GM_ST_FLIP: nb^=1u<<bit; break;}
				ro=(ro&~(255u<<(8*L)))|nb<<(8*L); }
		}
		if(pass!=rp||out!=ro) bad++;
	}
	printf("%-34s mismatches=%u (128 states x 2000)\n","stencil helpers vs per-lane",bad);
}
/* A toy kernel: colour slot 0 (u32), stencil slot 1 (u8), state taken from frag */
static uint32_t sc[W*H]; static uint8_t ss[W*H]; static unsigned st_calls;
static void pipe_stencil(const gm_tile *t, const gm_mask *m, const gm_frag *f){
	st_calls++;
	for(unsigned qy=0;qy<16;qy++) for(unsigned qx=0;qx<16;qx++){
		const uint32_t nib=m->fine[qy]>>(4*qx)&15; if(!nib) continue;
		uint8_t *sq=t->base[1]+(t->pix[1]+qy*t->row[1]+4*qx);
		uint32_t *cq=(uint32_t*)(t->base[0]+(t->pix[0]+qy*t->row[0]+4*qx)*4);
		uint32_t st; memcpy(&st,sq,4);
		const uint32_t cov=gm_lane_bytes(nib), pass=gm_stencil_test(st,f->stencil)&cov;
		for(int L=0;L<4;L++) if(pass>>(8*L)&1) cq[L]++;
		st=gm_stencil_write(st,f->stencil,cov); memcpy(sq,&st,4);
	}
}
static unsigned stencil_draw(const float *mat, uint32_t state){
	gm_geometry g={sq,2,0,4,2,GM_TRIANGLE_STRIP,0,0,GM_GEO_DISJOINT,{0,0,0},{1,1,0}};
	gm_draw dr={(const uint8_t*)mat,1,24,0,6,&g,pipe_stencil,0,state};
	gm_target t; memset(&t,0,sizeof t); t.n=2; t.att[0]=(gm_attachment){(uint8_t*)sc,W,H}; t.att[1]=(gm_attachment){ss,W,H};
	st_calls=0;
	for(unsigned ty=0;ty<H;ty+=32)for(unsigned tx=0;tx<W;tx+=32) gm_raster_tile(&t,tx,ty,&dr,1);
	return st_calls;
}
static void stencil_end_to_end(void){
	memset(sc,0,sizeof sc); memset(ss,0,sizeof ss);
	const float box[6]={.2f,.4f,0, .26f,0,.48f}, full[6]={-1,3,0, -1,0,3};
	const uint32_t bit=3;
	unsigned skipped = stencil_draw(full, GM_STENCIL_STATE(48, bit))==0;             /* NEVER, no op: skipped */
	stencil_draw(box, GM_STENCIL_STATE(48|128, bit));                                /* NEVER|SET: mark the box */
	stencil_draw(full, GM_STENCIL_STATE(16, bit));                                   /* IF_SET: colour inside */
	unsigned bad=0, inside=0;
	for(unsigned y=0;y<H;y++)for(unsigned x=0;x<W;x++){
		double u=(x+.5)/W, v=(y+.5)/H; int in=u>.2&&u<.6&&v>.26&&v<.74;
		uint32_t c=sc[saw(x,y,W)]; uint8_t s8=ss[saw(x,y,W)];
		if(c!=(uint32_t)in) bad++; if(s8!=(in?1u<<bit:0)) bad++; inside+=in;
	}
	stencil_draw(full, GM_STENCIL_STATE(16, bit+1));                                 /* after clearStencil(): next bit is 0, nothing passes */
	stencil_draw(full, GM_STENCIL_STATE(32|192, bit));                               /* IF_UNSET|FLIP: colour outside, flip everything */
	for(unsigned y=0;y<H;y++)for(unsigned x=0;x<W;x++){
		double u=(x+.5)/W, v=(y+.5)/H; int in=u>.2&&u<.6&&v>.26&&v<.74;
		if(sc[saw(x,y,W)]!=1u) bad++; if(ss[saw(x,y,W)]!=(in?0:1u<<bit)) bad++;
	}
	printf("%-34s wrongPixels=%u boxPixels=%u neverSkipped=%s\n","stencil mask, test, flip",bad,inside,skipped?"yes":"NO");
}

int main(void){
	const float a1[6]={.1f,.7f,0, .12f,0,.75f}, a2[6]={.5f,.35f,-.3f, .05f,.4f,.33f}, a3[6]={.9f,-.6f,.1f, .9f,.05f,-.7f};
	const float huge[6]={-5,20,0, -5,0,20}, absurd[6]={-1e9f,3e9f,0, -1e9f,0,3e9f};
	sprite(a1,6,GM_GEO_DISJOINT,"affine axis-aligned merged");
	sprite(a1,6,0,"affine axis-aligned split");
	sprite(a2,6,GM_GEO_DISJOINT,"affine rotated merged");
	sprite(a2,6,0,"affine rotated split");
	sprite(a3,6,0,"affine mirrored split");
	sprite(huge,6,GM_GEO_DISJOINT,"affine huge merged");
	sprite(absurd,6,0,"affine absurd zoom split");
	/* perspective sprite: w = 1 + .8u + .3v (in front) */
	const float p1[9]={.1f,.7f,.2f, .1f,.1f,.6f, 1,.8f,.3f};
	sprite(p1,9,GM_GEO_DISJOINT,"persp in front merged");
	sprite(p1,9,0,"persp in front split");
	/* crosses the camera plane: w = .5 - 1.5v (behind for v > 1/3) */
	const float p2[9]={.25f,.3f,-.6f, .2f,.1f,.0f, .5f,.1f,-1.5f};
	sprite(p2,9,GM_GEO_DISJOINT,"persp behind camera merged");
	sprite(p2,9,0,"persp behind camera split");
	/* almost edge-on */
	const float p3[9]={.5f,.4f,-.2f, .3f,.0f,.2f, 1,0,-.999f};
	sprite(p3,9,0,"persp nearly edge-on split");

	make_cube();
	/* ortho 3D (8 floats: rows x,y of const,x,y,z) */
	const float o1[8]={.5f,.2f,.08f,.12f, .5f,-.07f,.22f,.1f};
	cube_test(o1,8,1,"cube ortho");
	/* perspective 3D (12 floats), w = 3 + z + .2x: fully in front */
	const float q1[12]={1.5f,.4f,.15f,.6f, 1.5f,-.1f,.4f,.45f, 3,.2f,0,1};
	cube_test(q1,12,1,"cube persp in front");
	/* camera inside the cube's depth range: w = .3 + z */
	const float q2[12]={.15f,.3f,.1f,.5f, .15f,-.1f,.3f,.45f, .3f,0,0,1};
	cube_test(q2,12,0,"cube persp crossing w=0");
	lines_and_points();
	mrt_test();
	stencil_helpers();
	stencil_end_to_end();
	return 0;
}

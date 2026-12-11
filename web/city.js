"use strict";
/* JARVIS city: the market as an endless holographic city. WebGL2, no libraries.
   Districts are sectors, each an uneven cell with its own street grid; every scanned stock is a building
   and height is certainty. The top ten setups are landmark towers, the other candidates are office towers,
   the rest of the scanned stocks are low-rise blocks, and the index ETFs stand in the plaza. A river runs
   through it, and ordinary city carries on past the stocks until it fades into the haze.
   A spring camera flies between views (deck, district, inside one tower) and can roam freely:
   drag to orbit, right-drag or WASD to move, scroll to zoom toward the cursor. */

(() => {
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const TAU = Math.PI * 2;
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const easeOut = (t) => 1 - Math.pow(1 - t, 3);
  const R_TABLE = 8, PLAZA = 1.25, ROAD = 0.12, AVE = 0.22, RIVER_W = 0.84, CITY_R = 12, FAR_R = 30;
  const F4 = (v) => v.toFixed(4);
  const RIV = { a: 4.1, b: 1.3, f1: 0.21, p1: 0.4, c: 0.6, f2: 0.53, p2: 1.7 };
  const riverZ = (x) => RIV.a + RIV.b * Math.sin(RIV.f1 * x + RIV.p1) + RIV.c * Math.sin(RIV.f2 * x + RIV.p2);
  const riverDZ = (x) => RIV.b * RIV.f1 * Math.cos(RIV.f1 * x + RIV.p1) + RIV.c * RIV.f2 * Math.cos(RIV.f2 * x + RIV.p2);
  const riverD = (x, z) => Math.abs(z - riverZ(x)) / Math.sqrt(1 + riverDZ(x) ** 2);
  const GLSL_RIVER = `float rZ(float x){return ${F4(RIV.a)}+${F4(RIV.b)}*sin(${F4(RIV.f1)}*x+${F4(RIV.p1)})+${F4(RIV.c)}*sin(${F4(RIV.f2)}*x+${F4(RIV.p2)});}
float rD(vec2 p){float dz=${F4(RIV.b * RIV.f1)}*cos(${F4(RIV.f1)}*p.x+${F4(RIV.p1)})+${F4(RIV.c * RIV.f2)}*cos(${F4(RIV.f2)}*p.x+${F4(RIV.p2)});return abs(p.y-rZ(p.x))/sqrt(1.+dz*dz);}`;
  const FOG = `uniform vec3 uFogC;uniform vec2 uFogP;`;
  const FOV = 0.56;

  /* ------------------------------------------------------------ springs and pointer parallax */
  class Spring {
    constructor(v, k = 22, c = 9.5) { this.v = v; this.t = v; this.vel = 0; this.k = k; this.c = c; }
    // real elapsed time in small sub-steps, so motion keeps its speed when frames drop
    step(dt) { while (dt > 1e-6) { const h = Math.min(dt, 1 / 90); const a = (this.t - this.v) * this.k - this.vel * this.c; this.vel += a * h; this.v += this.vel * h; dt -= h; } }
    set(t) { this.t = t; }
    snap(t) { this.v = this.t = t; this.vel = 0; }
    get busy() { return Math.abs(this.t - this.v) > 0.002 || Math.abs(this.vel) > 0.002; }
  }
  const P = { tx: 0, ty: 0, x: 0, y: 0, vx: 0, vy: 0 };
  addEventListener("pointermove", (e) => { P.tx = (e.clientX / innerWidth) * 2 - 1; P.ty = (e.clientY / innerHeight) * 2 - 1; }, { passive: true });
  document.documentElement.addEventListener("pointerleave", () => { P.tx = 0; P.ty = 0; });
  function stepParallax(dt) {
    if (reduced) return;
    while (dt > 1e-6) {
      const h = Math.min(dt, 1 / 90), ax = (P.tx - P.x) * 34 - P.vx * 10.5, ay = (P.ty - P.y) * 34 - P.vy * 10.5;
      P.vx += ax * h; P.vy += ay * h; P.x += P.vx * h; P.y += P.vy * h; dt -= h;
    }
  }

  function hash(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0) / 4294967295; }
  function rngOf(seed) { let s = (seed * 4294967295) >>> 0 || 1; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; }
  const nearestAngle = (target, current) => target + Math.round((current - target) / TAU) * TAU;
  const wrap = (a) => ((a % TAU) + TAU) % TAU;

  /* ------------------------------------------------------------ colours (arctic glass) */
  const COL = {
    cyan: [0.37, 0.906, 1], ice: [0.91, 0.98, 1], amber: [1, 0.71, 0.28], mint: [0.31, 0.94, 0.66], coral: [1, 0.42, 0.42],
  };
  const CSS = { cyan: "94,231,255", ice: "232,250,255", amber: "255,181,71", mint: "78,240,168", coral: "255,107,107", text: "169,200,214" };

  /* ------------------------------------------------------------ vector helpers */
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const norm = (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

  /* ------------------------------------------------------------ shaders */
  const HEAD = "#version 300 es\nprecision highp float;\nprecision highp int;\n";
  const PAL = `\nuniform vec3 uCY;uniform vec3 uICE;\n#define CY uCY\n#define ICE uICE\nconst vec3 AMB=vec3(1.,.71,.28);const vec3 MINT=vec3(.31,.94,.66);const vec3 CORAL=vec3(1.,.42,.42);\n`;
  const FULL_VS = HEAD + `out vec2 vUv;void main(){vec2 p=vec2(float((gl_VertexID<<1)&2),float(gl_VertexID&2))*2.-1.;vUv=p*.5+.5;gl_Position=vec4(p,0.,1.);}`;

  const BG_FS = HEAD + `in vec2 vUv;out vec4 o;uniform vec2 uC;uniform vec2 uRes;uniform float uR,uDim,uHz;uniform vec3 uFogC;
void main(){vec2 d=(vUv-uC)*uRes;float r=length(d)/uR;vec3 c=uFogC*.45;
c+=uFogC*1.25*exp(-r*r*.7)*uDim;
float above=vUv.y-uHz;c=mix(c,uFogC*uDim,above<0.?1.:exp(-above*7.));
c+=uFogC*1.3*exp(-abs(above)*55.)*uDim;
o=vec4(c,1.);}`;

  const GND_VS = HEAD + `layout(location=0) in vec3 aPos;uniform mat4 uVP;out vec3 vP;void main(){vP=aPos;gl_Position=uVP*vec4(aPos,1.);}`;
  const GND_FS = HEAD + PAL + GLSL_RIVER + FOG + `in vec3 vP;out vec4 o;
uniform float uTime,uDim,uScan,uRiver,uStyle;uniform vec3 uLot;uniform vec4 uD[12];uniform vec4 uE[12];uniform int uND;uniform vec2 uPlaza;uniform vec4 uFocus;uniform vec4 uHov;uniform vec4 uShock[6];uniform vec3 uEye;
float blvd(vec2 p){float r=length(p);float rg=abs(fract(r/3.2+.5)-.5)*3.2;float a=atan(p.y,p.x);float k=floor(a/.5235988+.5);return min(rg,r*abs(sin(a-k*.5235988)));}
float ln(float d,float w){float fw=fwidth(d);return 1.-smoothstep(w,w+fw*1.5,d);}
void main(){
 vec2 p=vP.xz;float r=length(p);
 float fog=exp(-max(length(vP-uEye)-uFogP.x,0.)*uFogP.y);
 float b1=1e9,b2=1e9;int i1=0,i2=0;
 for(int i=0;i<12;i++){if(i>=uND)break;vec2 d=p-uD[i].xy;float v=dot(d,d)-uD[i].z;if(v<b1){b2=b1;i2=i1;b1=v;i1=i;}else if(v<b2){b2=v;i2=i;}}
 float edge=uND>1?(b2-b1)/(2.*max(length(uD[i2].xy-uD[i1].xy),1e-3)):1e3;
 vec4 D=uD[i1],E=uE[i1];float B=E.x,vis=E.y,hov=E.z;
 bool plaza=max(abs(p.x),abs(p.y))<${F4(PLAZA)};
 vec2 q=p-D.xy;float ca=cos(D.w),sa=sin(D.w);q=vec2(ca*q.x+sa*q.y,-sa*q.x+ca*q.y);
 vec2 g=q/B;vec2 k=floor(g+.5);vec2 dl=abs(g-k)*B;
 vec2 ave=vec2(mod(k.x,4.)<.5?1.:0.,mod(k.y,4.)<.5?1.:0.);
 vec2 hw=mix(vec2(${F4(ROAD / 2)}),vec2(${F4(AVE / 2)}),ave);
 float st=max(1.-smoothstep(hw.x-.012,hw.x+.012,dl.x),1.-smoothstep(hw.y-.012,hw.y+.012,dl.y));
 st=max(st,1.-smoothstep(${F4(ROAD / 2)}-.012,${F4(ROAD / 2)}+.012,edge));
 vec3 lot=uLot*(1.+1.15*exp(-r*.13));
 vec3 c=mix(lot,vec3(.003,.01,.017),st);
 float kerb=min(abs(dl.x-hw.x),abs(dl.y-hw.y));
 c+=CY*ln(kerb,.007)*.13*(1.-st*.6);
 c+=CY*(ave.x*ln(dl.x,.009)*step(.5,fract(q.y/.26))+ave.y*ln(dl.y,.009)*step(.5,fract(q.x/.26)))*.32;
 if(!plaza){c+=CY*ln(abs(edge-${F4(ROAD / 2)}),.01)*(.16+.6*hov)*vis;c+=CY*.035*hov*step(${F4(ROAD / 2)},edge);}
 if(uStyle>.5&&uStyle<1.5)c+=CY*(ave.x*ln(dl.x,.011)+ave.y*ln(dl.y,.011))*.2*(1.-st*.3);
 if(uStyle>1.5&&uStyle<2.5){vec2 hp=p/.62;vec2 r2=vec2(1.,1.7320508);vec2 a2=mod(hp,r2)-r2*.5;vec2 b2=mod(hp-r2*.5,r2)-r2*.5;vec2 gv=dot(a2,a2)<dot(b2,b2)?a2:b2;
  float hx=max(dot(abs(gv),vec2(.5,.8660254)),abs(gv.x));c+=CY*ln(abs(.5-hx)*.62,.006)*.13*(1.-st);}
 if(uStyle>2.5&&uStyle<3.5&&r>${F4(PLAZA + 0.35)}){float bv=blvd(p);float road=1.-smoothstep(.2,.24,bv);
  c=mix(c,uLot*.45,road);c+=CY*ln(abs(bv-.22),.01)*.38;c+=ICE*ln(bv,.008)*.22*step(.5,fract((p.x+p.y)*1.4-uTime*.25));}
 if(uStyle>3.5)c+=CY*ln(abs(fract(r*.22-uTime*.3)-.5)*4.5,.04)*.11*exp(-r*.06);
 float rv=rD(p)+(1.-uRiver)*9.;float water=1.-smoothstep(${F4(RIVER_W / 2)}-.02,${F4(RIVER_W / 2)}+.02,rv);
 if(water>0.){vec3 wc=vec3(.002,.009,.018);
  wc+=CY*.05*(.5+.5*sin(p.x*6.+uTime*1.1+sin(p.y*4.+p.x)*2.))*(1.-rv/${F4(RIVER_W / 2)});
  wc+=ICE*.05*pow(.5+.5*sin(p.x*13.-uTime*.8+p.y*3.),12.);
  float br=max(ave.x*(1.-smoothstep(hw.x-.01,hw.x+.01,dl.x)),ave.y*(1.-smoothstep(hw.y-.01,hw.y+.01,dl.y)));
  c=mix(c,mix(wc,uLot*1.45,br),water);
  c+=CY*br*water*ln(min(abs(dl.x-hw.x),abs(dl.y-hw.y)),.006)*.5;}
 c+=CY*ln(abs(rv-${F4(RIVER_W / 2)}),.012)*.55*uRiver;
 if(plaza){float m=max(abs(p.x),abs(p.y));vis=uPlaza.x;hov=uPlaza.y;c=uLot*1.25;
  c+=CY*(ln(abs(m-${F4(PLAZA - 0.07)}),.012)*.6+ln(abs(r-.95),.008)*.3+ln(abs(r-.42),.01)*.5);
  c+=CY*ln(min(abs(p.x-p.y),abs(p.x+p.y))*.7071,.006)*.12*step(.55,r);c+=CY*.035*hov;}
 c*=mix(.32,1.,vis);
 vec2 fg=p/1.5;vec2 fd=abs(fract(fg-.5)-.5)/fwidth(fg);c+=CY*(1.-min(min(fd.x,fd.y),1.))*.045*smoothstep(12.,36.,r);
 float sc=(p.x*.8+p.y*.6)-uScan;c+=CY*exp(-sc*sc*5.)*.06*smoothstep(40.,8.,r);
 if(uHov.w>0.){float dh=length(p-uHov.xy);c+=CY*exp(-pow(max(dh-uHov.z,0.),2.)*22.)*.22*uHov.w;}
 if(uFocus.w>0.){float df=length(p-uFocus.xy);float an=atan(p.y-uFocus.y,p.x-uFocus.x);
  float ds=step(.45,fract(an/6.2831853*10.+uTime*.12));c+=ICE*ln(abs(df-uFocus.z),.014)*ds*uFocus.w*1.3;
  c+=CY*ln(abs(df-uFocus.z*1.35),.008)*uFocus.w*.5;c+=CY*exp(-df*df*5.)*.14*uFocus.w;}
 for(int i=0;i<6;i++){vec4 sh=uShock[i];float age=uTime-sh.z;if(age>0.&&age<1.8){float kk=1.-age/1.8;vec3 sc2=sh.w<1.5?AMB:sh.w<2.5?mix(MINT,ICE,.3):CORAL;
  float dd=abs(length(p-sh.xy)-age*2.4);c+=sc2*ln(dd,.03)*kk*1.8;c+=sc2*exp(-dd*dd*30.)*kk*.25;}}
 c=mix(uFogC,c,fog);
 o=vec4(c*uDim,1.);}`;

  const BLD_VS = HEAD + `layout(location=0) in vec3 aPos;layout(location=1) in vec3 aNrm;layout(location=2) in vec3 aUvk;layout(location=3) in float aBid;
uniform mat4 uVP;uniform highp sampler2D uData;uniform int uPass;
out vec3 vPos;out vec3 vNrm;out vec3 vUvk;flat out vec4 vA;flat out vec4 vB;
void main(){int id=int(aBid+.5);vA=texelFetch(uData,ivec2(id,0),0);vB=texelFetch(uData,ivec2(id,1),0);
 vec3 p=aPos;p.y*=vB.y;vPos=p;vNrm=aNrm;vUvk=aUvk;
 bool xr=vA.w>.01;gl_Position=((uPass==0&&xr)||(uPass==1&&!xr)||vB.y<.002)?vec4(2.,2.,2.,1.):uVP*vec4(p,1.);}`;
  const BLD_FS = HEAD + PAL + `in vec3 vPos;in vec3 vNrm;in vec3 vUvk;flat in vec4 vA;flat in vec4 vB;
uniform vec3 uEye,uGlass;uniform float uTime,uDim,uGlow;out vec4 o;` + FOG + `
float h21(vec2 p){p=fract(p*vec2(123.34,456.21));p+=dot(p,p+45.32);return fract(p.x*p.y);}
void main(){
 float st=vA.x,hi=vA.y,vis=vA.z,xr=vA.w;
 vec3 N=normalize(vNrm);vec3 V=normalize(uEye-vPos);
 float ndv=clamp(abs(dot(N,V)),0.,1.);float fres=pow(1.-ndv,3.);
 if(st>6.5&&st<7.5){vec3 c=MINT*(.1+.35*fres)+CY*.05;c+=MINT*.18*smoothstep(.0,.5,vUvk.y);o=vec4(c*mix(.25,1.,vis)*uDim,1.);return;}
 vec3 wc=mix(CY,ICE,.4);float wd=.45;vec3 tint=vec3(0.);
 if(st<.5){wc=mix(CY,ICE,.3)*.7;wd=.2;}
 else if(st<1.5){wc=mix(CY,ICE,.4);wd=.42;}
 else if(st<2.5){wc=mix(CY,ICE,.55);wd=.6;}
 else if(st<3.5){wc=AMB;wd=.72;tint=AMB*.05;}
 else if(st<4.5){wc=mix(MINT,ICE,.25);wd=.82;tint=AMB*.06;}
 else if(st<5.5){wc=CORAL*.75;wd=.3;tint=CORAL*.03;}
 else if(st<6.5){wc=CY*.45;wd=.22;}
 else if(st<8.5){wc=ICE;wd=.55;}
 else if(st<9.5){wc=CY;wd=.8;}
 else{wc=mix(CY,ICE,.25)*.5;wd=.15;tint=-vec3(.007,.02,.03);}
 vec3 R=reflect(-V,N);float sky=clamp(R.y*.5+.5,0.,1.);
 vec3 glass=uGlass+mix(uGlass*.55,CY*.27,sky*sky)*.42+tint;
 vec3 c=glass;
 float win=0.;
 if(vUvk.z<.5){
  vec2 g=vec2(vUvk.x/.085,vUvk.y/.11);vec2 cell=floor(g);vec2 f=fract(g);vec2 fw=fwidth(g);
  float aa=clamp(1.3-max(fw.x,fw.y)*1.4,0.,1.);
  float m=smoothstep(.14,.14+fw.x,f.x)*smoothstep(.86,.86-fw.x,f.x)*smoothstep(.24,.24+fw.y,f.y)*smoothstep(.8,.8-fw.y,f.y);
  float r=h21(cell+vB.z*97.13+floor(vPos.xz*1.7)*13.1);float on=step(1.-wd,r);
  on*=.72+.28*sin(uTime*(.4+r*1.6)+r*50.);
  win=mix(wd*.38,m*on,aa);
  c+=CY*.035*(.5+.5*sin(vUvk.y*42.-uTime*1.6));
 }else{c=glass*1.25+CY*.05;}
 c+=wc*win*1.25*uGlow;
 c+=CY*fres*.5;
 c+=CY*exp(-vPos.y*6.)*.18;
 c+=(CY*.25+ICE*.25)*hi*(.35+fres);
 c*=mix(.16,1.,vis);
 c=mix(uFogC,c,exp(-max(length(vPos-uEye)-uFogP.x,0.)*uFogP.y));
 float al=mix(1.,.1+fres*.42+win*.12,xr);
 o=vec4(c*uDim*al,al);}`;

  const LIN_VS = HEAD + `layout(location=0) in vec3 aPos;layout(location=1) in float aBid;layout(location=2) in float aW;layout(location=3) in float aSpin;
uniform mat4 uVP;uniform highp sampler2D uData;uniform float uTime;uniform vec3 uEye;uniform vec2 uFogP;flat out vec4 vA;out float vW;out float vF;
void main(){int id=int(aBid+.5);vA=texelFetch(uData,ivec2(id,0),0);vec4 B=texelFetch(uData,ivec2(id,1),0);vW=aW;vec3 p=aPos;
 if(aSpin!=0.){float an=uTime*aSpin;float c=cos(an),s=sin(an);p.xz=mat2(c,-s,s,c)*p.xz;}
 p.y*=B.y;vF=exp(-max(length(p-uEye)-uFogP.x,0.)*uFogP.y);gl_Position=B.y<.002?vec4(2.,2.,2.,1.):uVP*vec4(p,1.);}`;
  const LIN_FS = HEAD + PAL + `flat in vec4 vA;in float vW;in float vF;uniform float uDim;out vec4 o;
void main(){float st=vA.x;vec3 c=CY*.6;
 if(st<.5)c=CY*.2;else if(st<1.5)c=CY*.55;else if(st<2.5)c=mix(CY,ICE,.5)*.95;else if(st<3.5)c=AMB*1.3;else if(st<4.5)c=mix(MINT,ICE,.3)*1.15;
 else if(st<5.5)c=CORAL*.5;else if(st<6.5)c=CY*.22;else if(st<7.5)c=MINT*.25;else if(st<8.5)c=ICE*.8;else if(st<9.5)c=CY*1.1;else c=CY*.11;
 c+=ICE*vA.y*.8;c*=mix(1.,.55,vA.w);o=vec4(c*vW*mix(.12,1.,vA.z)*uDim*vF,1.);}`;

  const PTS_VS = HEAD + PAL + `layout(location=0) in vec3 aP;layout(location=1) in vec4 aT;layout(location=2) in float aBid;
uniform mat4 uVP;uniform float uTime,uF,uDim;uniform highp sampler2D uData;uniform vec3 uEye;uniform vec2 uFogP;out vec4 vC;
void main(){float ty=aT.x;vec3 p=aP;vec4 col=vec4(CY,1.);float sz=aT.w;
 if(ty<.5){float u=fract(aT.y+uTime*abs(aT.z));if(aT.z<0.)u=1.-u;vec2 dir=vec2(cos(aP.z),sin(aP.z));vec2 xz=aP.xy+dir*u*aT.w;
  p=vec3(xz.x,.03,xz.y);sz=.055;col.rgb=aT.z>0.?ICE:AMB*.85;col.a=smoothstep(0.,.08,u)*smoothstep(1.,.92,u);}
 else if(ty<2.5){float f=fract(aP.y+uTime*aT.z);p.y=f*7.5;col.rgb=CY*.55;col.a=sin(f*3.14159)*.7;}
 else{int id=int(aBid+.5);vec4 A=texelFetch(uData,ivec2(id,0),0);vec4 B=texelFetch(uData,ivec2(id,1),0);
  float bl=.25+.75*step(.55,fract(uTime*.7+aT.y));col.rgb=B.w>0.?MINT:CORAL;col.a=bl*mix(.08,1.,A.z)*(1.-A.w*.6);p.y*=B.y;if(B.y<.002)col.a=0.;}
 col.a*=exp(-max(length(p-uEye)-uFogP.x,0.)*uFogP.y);
 vec4 cp=uVP*vec4(p,1.);gl_Position=cp;gl_PointSize=clamp(sz*uF/max(cp.w,.01),1.,36.);vC=vec4(col.rgb,col.a*uDim);}`;
  const PTS_FS = HEAD + `in vec4 vC;out vec4 o;void main(){float d=length(gl_PointCoord-.5)*2.;float a=exp(-d*d*3.5)*(1.-smoothstep(.75,1.,d));o=vec4(vC.rgb*vC.a*a*1.4,1.);}`;

  const BEAM_VS = HEAD + `layout(location=0) in vec3 aBase;layout(location=1) in vec2 aC;layout(location=2) in float aBid;
uniform mat4 uVP;uniform vec3 uEye;uniform vec2 uFogP;uniform highp sampler2D uData;out vec2 vC;out float vF;flat out vec4 vA;
void main(){int id=int(aBid+.5);vA=texelFetch(uData,ivec2(id,0),0);vec4 B=texelFetch(uData,ivec2(id,1),0);
 vec3 base=aBase;base.y*=B.y;vec3 te=uEye-base;vec3 rt=normalize(vec3(te.z,0.,-te.x));
 vec3 p=base+rt*aC.x*.11+vec3(0.,aC.y*7.,0.);vC=aC;vF=exp(-max(length(base-uEye)-uFogP.x,0.)*uFogP.y);gl_Position=uVP*vec4(p,1.);}`;
  const BEAM_FS = HEAD + PAL + `in vec2 vC;in float vF;flat in vec4 vA;uniform float uTime,uDim;out vec4 o;
void main(){float st=vA.x;float k=(st>2.5&&st<3.5)?.85+.15*sin(uTime*5.):(st>3.5&&st<4.5)?.5:0.;if(k<=0.){discard;}
 float a=clamp(1.-abs(vC.x),0.,1.);a*=a*a;float h=pow(clamp(1.-vC.y,0.,1.),1.8);
 float pul=st<3.5?.45+.55*smoothstep(.75,1.,fract(vC.y*2.5-uTime*1.2)):1.;
 vec3 c=st<3.5?AMB:mix(AMB,ICE,.35);o=vec4(c*a*h*k*pul*1.7*mix(.1,1.,vA.z)*uDim*vF,1.);}`;

  const FX_VS = HEAD + `layout(location=0) in vec3 aPos;layout(location=1) in vec4 aCol;layout(location=2) in float aMove;
uniform mat4 uVP;uniform float uLift;out vec4 vC;void main(){vec3 p=aPos;p.y+=aMove*uLift;vC=aCol;gl_Position=uVP*vec4(p,1.);}`;
  const FX_FS = HEAD + `in vec4 vC;uniform float uK;out vec4 o;void main(){o=vec4(vC.rgb*vC.a*uK,1.);}`;

  const PRE_FS = HEAD + `in vec2 vUv;out vec4 o;uniform sampler2D uTex;uniform vec2 uTexel;uniform float uThr;
void main(){vec3 c=(texture(uTex,vUv+uTexel*vec2(-.5,-.5)).rgb+texture(uTex,vUv+uTexel*vec2(.5,-.5)).rgb+texture(uTex,vUv+uTexel*vec2(-.5,.5)).rgb+texture(uTex,vUv+uTexel*vec2(.5,.5)).rgb)*.25;
 c=clamp(c,0.,64.);if(any(isnan(c)))c=vec3(0.);float l=max(c.r,max(c.g,c.b));c*=max(l-uThr,0.)/max(l,1e-4);o=vec4(c,1.);}`;
  const BLUR_FS = HEAD + `in vec2 vUv;out vec4 o;uniform sampler2D uTex;uniform vec2 uDir;
void main(){vec3 c=texture(uTex,vUv).rgb*.227;c+=(texture(uTex,vUv+uDir*1.3846).rgb+texture(uTex,vUv-uDir*1.3846).rgb)*.3162;c+=(texture(uTex,vUv+uDir*3.2308).rgb+texture(uTex,vUv-uDir*3.2308).rgb)*.0703;o=vec4(c,1.);}`;
  const COMP_FS = HEAD + `in vec2 vUv;out vec4 o;uniform sampler2D uScene,uB1,uB2;uniform float uBloom;
void main(){vec3 c=texture(uScene,vUv).rgb;c+=texture(uB1,vUv).rgb*.75*uBloom+texture(uB2,vUv).rgb*1.05*uBloom;
 c=vec3(1.)-exp(-c*1.2);vec2 q=vUv-.5;c*=1.-dot(q,q)*.5;
 c+=(fract(sin(dot(gl_FragCoord.xy,vec2(12.9898,78.233)))*43758.5453)-.5)/255.;o=vec4(c,1.);}`;

  /* ------------------------------------------------------------ state */
  const G = {
    cv: null, ov: null, oc: null, gl: null, w: 0, h: 0, dpr: 1, opts: null, ok: false,
    route: { page: "command" }, area: { x: 0, y: 0, w: 0, h: 0 }, blocked: [],
    bld: [], byTicker: new Map(), districts: [], plazaVis: 1, hover: null, hoverWedge: -2,
    tags: new Map(), tagsEl: null, tipEl: null, drag: null, keys: new Set(),
    lastInteract: -1e9, auto: 0.035, mood: "idle", glow: new Spring(1, 8, 5), wheelLock: 0,
    shocks: [], syncKey: "", nb: 0, data: null, dataW: 256, keepCam: false, roam: { sec: null, since: 0 },
    ladder: null, ladderKey: "", elev: new Spring(0, 12, 7), t0: performance.now(),
    world: "scan", builtWorld: null, fly: null, info: { name: "", sub: "" }, card: null, sky: "calm",
    css: { cyan: CSS.cyan, ice: CSS.ice },
  };
  // the active city's colours, eased toward the target after each flight
  const PALV = { cy: new Float32Array([0.37, 0.906, 1]), ice: new Float32Array([0.91, 0.98, 1]), lot: new Float32Array([0.008, 0.024, 0.036]), glass: new Float32Array([0.018, 0.05, 0.075]) };
  const CAM = {
    yaw: new Spring(0.55, 18, 8.5), el: new Spring(0.62, 18, 8.5), zoom: new Spring(1.7, 14, 7.5),
    tx: new Spring(0, 16, 8), ty: new Spring(0, 16, 8), tz: new Spring(0, 16, 8),
    cx: new Spring(0), cy: new Spring(0), rp: new Spring(240), dim: new Spring(1, 7, 5), xr: new Spring(0, 9, 6),
  };
  const V = { eye: [0, 0, 0], fwd: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], f: 500, cx: 0, cy: 0, dist: 30, near: 0.1, far: 80, vp: new Float32Array(16) };
  const T = { sx: 0, sy: 0, z: 0, s: 1 };
  const PASSIVE = new Set(["wire", "history", "premarket"]);  // pages where the city is scenery, not a control
  const FOG_C = new Float32Array([0.011, 0.036, 0.052]);
  // market-mood sky: the fog/haze colour eases toward this over ~2 s
  const SKY = { calm: [0.011, 0.036, 0.052], storm: [0.008, 0.047, 0.040] };
  const FOG_T = new Float32Array(FOG_C);

  function proj(x, y, z) {
    const d = [x - V.eye[0], y - V.eye[1], z - V.eye[2]];
    const zc = dot(d, V.fwd);
    if (zc < V.near) return false;
    T.sx = V.cx + (V.f * dot(d, V.right)) / zc; T.sy = V.cy - (V.f * dot(d, V.up)) / zc; T.z = zc; T.s = V.f / zc;
    return true;
  }
  function ray(px, py) {
    const a = (px - V.cx) / V.f, b = (py - V.cy) / V.f;
    return { o: V.eye, d: norm([V.fwd[0] + V.right[0] * a - V.up[0] * b, V.fwd[1] + V.right[1] * a - V.up[1] * b, V.fwd[2] + V.right[2] * a - V.up[2] * b]) };
  }
  function groundAt(px, py, y = 0) {
    const r = ray(px, py);
    if (Math.abs(r.d[1]) < 1e-4) return null;
    const t = (y - r.o[1]) / r.d[1];
    if (t < 0) return null;
    return [r.o[0] + r.d[0] * t, y, r.o[2] + r.d[2] * t];
  }

  /* ------------------------------------------------------------ GL plumbing */
  let gl, HDR = false, FMT, PR = {}, VAO = {}, FB = {}, dataTex = null, SAMPLES = 4;
  function shader(type, src) {
    const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) { console.error(gl.getShaderInfoLog(s), src.split("\n").slice(0, 3).join(" ")); }
    return s;
  }
  function program(vs, fs) {
    const p = gl.createProgram();
    gl.attachShader(p, shader(gl.VERTEX_SHADER, vs)); gl.attachShader(p, shader(gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) console.error(gl.getProgramInfoLog(p));
    const u = {};
    const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) { const info = gl.getActiveUniform(p, i); u[info.name.replace(/\[0\]$/, "")] = gl.getUniformLocation(p, info.name); }
    return { p, u };
  }
  function use(pr) { gl.useProgram(pr.p); return pr.u; }
  function makeVao(attrs, index) {
    const v = gl.createVertexArray(), bufs = [];
    gl.bindVertexArray(v);
    for (const [loc, size, data] of attrs) {
      const b = gl.createBuffer(); bufs.push(b);
      gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 0, 0);
    }
    if (index) { const b = gl.createBuffer(); bufs.push(b); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, b); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, index, gl.STATIC_DRAW); }
    gl.bindVertexArray(null);
    return { v, bufs, n: index ? index.length : attrs.length ? attrs[0][2].length / attrs[0][1] : 0 };
  }
  function dropVao(o) { if (!o) return; for (const b of o.bufs) gl.deleteBuffer(b); gl.deleteVertexArray(o.v); }

  function tex(w, h) {
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texStorage2D(gl.TEXTURE_2D, 1, FMT, w, h);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  }
  function fbOf(t) { const f = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, f); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0); return f; }
  function buildTargets(W, H) {
    for (const k of ["ms", "scene", "a1", "b1", "a2", "b2"]) if (FB[k]) gl.deleteFramebuffer(FB[k].f);
    for (const k of ["scene", "a1", "b1", "a2", "b2"]) if (FB[k]) gl.deleteTexture(FB[k].t);
    if (FB.ms) { gl.deleteRenderbuffer(FB.ms.c); gl.deleteRenderbuffer(FB.ms.d); }
    const c = gl.createRenderbuffer(); gl.bindRenderbuffer(gl.RENDERBUFFER, c); gl.renderbufferStorageMultisample(gl.RENDERBUFFER, SAMPLES, FMT, W, H);
    const d = gl.createRenderbuffer(); gl.bindRenderbuffer(gl.RENDERBUFFER, d); gl.renderbufferStorageMultisample(gl.RENDERBUFFER, SAMPLES, gl.DEPTH_COMPONENT24, W, H);
    const f = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, f);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, c);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, d);
    FB.ms = { f, c, d, w: W, h: H };
    const mk = (w, h) => { const t = tex(w, h); return { t, f: fbOf(t), w, h }; };
    FB.scene = mk(W, H);
    const w2 = Math.max(1, W >> 1), h2 = Math.max(1, H >> 1), w4 = Math.max(1, W >> 2), h4 = Math.max(1, H >> 2);
    FB.a1 = mk(w2, h2); FB.b1 = mk(w2, h2); FB.a2 = mk(w4, h4); FB.b2 = mk(w4, h4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  function initGL() {
    gl = G.cv.getContext("webgl2", { antialias: false, alpha: false, depth: false, stencil: false, powerPreference: "high-performance" });
    if (!gl) return false;
    G.gl = gl;
    HDR = !!gl.getExtension("EXT_color_buffer_float");
    FMT = HDR ? gl.RGBA16F : gl.RGBA8;
    SAMPLES = Math.min(4, gl.getParameter(gl.MAX_SAMPLES) || 1);
    PR.bg = program(FULL_VS, BG_FS); PR.gnd = program(GND_VS, GND_FS); PR.bld = program(BLD_VS, BLD_FS);
    PR.lin = program(LIN_VS, LIN_FS); PR.pts = program(PTS_VS, PTS_FS); PR.beam = program(BEAM_VS, BEAM_FS);
    PR.fx = program(FX_VS, FX_FS); PR.pre = program(FULL_VS, PRE_FS); PR.blur = program(FULL_VS, BLUR_FS); PR.comp = program(FULL_VS, COMP_FS);
    VAO.full = gl.createVertexArray();
    buildGround();
    return true;
  }

  function buildGround() {
    const S = 240;
    VAO.gnd = makeVao([[0, 3, new Float32Array([-S, 0, -S, S, 0, -S, S, 0, S, -S, 0, S])]], new Uint32Array([0, 1, 2, 0, 2, 3]));
  }

  /* ------------------------------------------------------------ city geometry */
  const ngon = (n, rot = 0, rx = 1, rz = 1) => Array.from({ length: n }, (_, i) => { const a = rot + (i * TAU) / n; return [Math.cos(a) * rx, Math.sin(a) * rz]; });
  const rect = (w, d) => [[w, d], [-w, d], [-w, -d], [w, -d]];
  function trilobe() {
    const out = [];
    for (let k = 0; k < 3; k++) {
      const a = (k * TAU) / 3 - Math.PI / 2;
      for (const [da, r] of [[-0.52, 0.5], [-0.2, 0.98], [0.2, 0.98], [0.52, 0.5]]) out.push([Math.cos(a + da) * r, Math.sin(a + da) * r]);
      out.push([Math.cos(a + TAU / 6) * 0.32, Math.sin(a + TAU / 6) * 0.32]);
    }
    return out;
  }
  function sail() { const o = []; for (let i = 0; i <= 8; i++) { const a = -Math.PI / 2 + (i * Math.PI) / 8; o.push([-0.3 + Math.cos(a) * 0.9, Math.sin(a)]); } return o; }
  const POLY = {
    sq: ngon(4, Math.PI / 4), rsq: [[1, 0.62], [0.62, 1], [-0.62, 1], [-1, 0.62], [-1, -0.62], [-0.62, -1], [0.62, -1], [1, -0.62]].map(([x, z]) => [x * 0.76, z * 0.76]),
    hex: ngon(6), oct: ngon(8, Math.PI / 8), cyl: ngon(18), tri: ngon(3, -Math.PI / 2), triD: ngon(3, Math.PI / 2),
    lobe: trilobe(), sail: sail(), slab: rect(0.22, 0.9), bridge: rect(1, 0.3), rect: rect(1, 0.62), tree: ngon(6),
  };
  const ARCH = {
    needle: (h) => {
      const T = [[0, 0.24, 1], [0.24, 0.42, 0.84], [0.42, 0.56, 0.68], [0.56, 0.67, 0.54], [0.67, 0.76, 0.42], [0.76, 0.83, 0.31]];
      const s = T.map(([a, b, k]) => ({ poly: POLY.lobe, y0: a * h, y1: b * h, s0: k, s1: k * 0.96 }));
      s.push({ poly: POLY.hex, y0: 0.83 * h, y1: 0.9 * h, s0: 0.2, s1: 0.15 });
      s.push({ poly: POLY.hex, y0: 0.9 * h, y1: h, s0: 0.11, s1: 0.012, cap: false });
      return s;
    },
    twist: (h) => [{ poly: POLY.rsq, y0: 0, y1: h * 0.97, s0: 0.98, s1: 0.76, r0: 0, r1: Math.PI / 2, steps: 16 }, { poly: POLY.rsq, y0: h * 0.97, y1: h, s0: 0.62, s1: 0.5, r0: Math.PI / 2, r1: Math.PI / 2 }],
    sail: (h) => [{ poly: POLY.sail, y0: 0, y1: h * 0.93, s0: 1, s1: 0.3, ox0: 0, ox1: -0.42, steps: 10 }, { poly: POLY.hex, y0: h * 0.7, y1: h * 1.06, s0: 0.07, s1: 0.015, ox0: -0.55, ox1: -0.55, cap: false }],
    blades: (h) => [
      { poly: POLY.tri, y0: 0, y1: h, s0: 0.66, s1: 0.62, ox0: -0.5, ox1: -0.5 }, { poly: POLY.tri, y0: h, y1: h * 1.1, s0: 0.62, s1: 0.04, ox0: -0.5, ox1: -0.5, cap: false },
      { poly: POLY.triD, y0: 0, y1: h * 0.82, s0: 0.6, s1: 0.56, ox0: 0.55, ox1: 0.55 }, { poly: POLY.triD, y0: h * 0.82, y1: h * 0.9, s0: 0.56, s1: 0.04, ox0: 0.55, ox1: 0.55, cap: false },
    ],
    crown: (h) => [
      { poly: POLY.cyl, y0: 0, y1: 0.64 * h, s0: 1, s1: 0.9 }, { poly: POLY.cyl, y0: 0.64 * h, y1: 0.79 * h, s0: 0.76, s1: 0.72 },
      { poly: POLY.cyl, y0: 0.79 * h, y1: 0.9 * h, s0: 0.58, s1: 0.54 }, { poly: POLY.cyl, y0: 0.925 * h, y1: 0.945 * h, s0: 1.05, s1: 1.05, capBot: true },
      { poly: POLY.hex, y0: 0.9 * h, y1: 1.03 * h, s0: 0.08, s1: 0.01, cap: false },
    ],
    stack: (h) => Array.from({ length: 5 }, (_, i) => ({ poly: POLY.rect, y0: (i * h) / 5, y1: ((i + 1) * h) / 5, s0: 1 - i * 0.08, s1: 1 - i * 0.08, r0: i % 2 ? 0.34 : -0.18, r1: i % 2 ? 0.34 : -0.18, ox0: i % 2 ? 0.1 : -0.08, ox1: i % 2 ? 0.1 : -0.08 })),
    obelisk: (h) => [{ poly: POLY.sq, y0: 0, y1: 0.86 * h, s0: 1, s1: 0.42 }, { poly: POLY.sq, y0: 0.86 * h, y1: h, s0: 0.42, s1: 0.012, cap: false }],
    frame: (h) => [
      { poly: POLY.slab, y0: 0, y1: h, ox0: -0.76, ox1: -0.76 }, { poly: POLY.slab, y0: 0, y1: h, ox0: 0.76, ox1: 0.76 },
      { poly: POLY.bridge, y0: h * 0.88, y1: h, capBot: true },
    ],
  };
  const LANDMARKS = ["twist", "crown", "sail", "blades", "obelisk", "stack", "frame", "twist", "crown"];
  const MID = [
    (h) => [{ poly: POLY.sq, y0: 0, y1: h * 0.72, s0: 0.9, s1: 0.9 }, { poly: POLY.sq, y0: h * 0.72, y1: h, s0: 0.64, s1: 0.64 }],
    (h) => [{ poly: POLY.oct, y0: 0, y1: h, s0: 0.86, s1: 0.74 }],
    (h) => [{ poly: POLY.rect, y0: 0, y1: h * 0.6 }, { poly: POLY.rect, y0: h * 0.6, y1: h, s0: 0.66, s1: 0.66, ox0: 0.18, ox1: 0.18 }],
    (h) => [{ poly: POLY.cyl, y0: 0, y1: h * 0.84, s0: 0.8, s1: 0.8 }, { poly: POLY.cyl, y0: h * 0.84, y1: h, s0: 0.56, s1: 0.5 }],
    (h) => [{ poly: POLY.hex, y0: 0, y1: h, s0: 0.86, s1: 0.86, r0: 0, r1: 0.55, steps: 4 }],
  ];

  /* ------------------------------------------------------------ one city per strategy */
  // Dome from stacked rings: y0..y1 of the building, radius s at the base.
  const dome = (y0, y1, s = 1, n = 6) => Array.from({ length: n }, (_, i) => {
    const a0 = (i / n) * (Math.PI / 2), a1 = ((i + 1) / n) * (Math.PI / 2);
    return { poly: POLY.cyl, y0: y0 + Math.sin(a0) * (y1 - y0), y1: y0 + Math.sin(a1) * (y1 - y0), s0: Math.cos(a0) * s, s1: Math.max(0.02, Math.cos(a1) * s), cap: false };
  });
  const colonnade = (y0, y1, rad, k, thick = 0.07) => Array.from({ length: k }, (_, i) => {
    const a = (i / k) * TAU, ox = Math.cos(a) * rad, oz = Math.sin(a) * rad;
    return { poly: POLY.oct, y0, y1, s0: thick, s1: thick, ox0: ox, ox1: ox, oz0: oz, oz1: oz, cap: false };
  });
  Object.assign(ARCH, {
    // earnings: art-deco setbacks and spires
    deco: (h) => [
      { poly: POLY.sq, y0: 0, y1: 0.5 * h, s0: 1, s1: 1 }, { poly: POLY.sq, y0: 0.5 * h, y1: 0.67 * h, s0: 0.8, s1: 0.8 },
      { poly: POLY.sq, y0: 0.67 * h, y1: 0.79 * h, s0: 0.62, s1: 0.62 }, { poly: POLY.oct, y0: 0.79 * h, y1: 0.87 * h, s0: 0.46, s1: 0.4 },
      { poly: POLY.oct, y0: 0.87 * h, y1: 1.08 * h, s0: 0.2, s1: 0.015, cap: false },
    ],
    sunburst: (h) => [
      { poly: POLY.sq, y0: 0, y1: 0.62 * h, s0: 1, s1: 0.94 }, { poly: POLY.sq, y0: 0.62 * h, y1: 0.69 * h, s0: 0.82, s1: 0.82 },
      ...[0, 1, 2, 3].map((i) => ({ poly: POLY.oct, y0: (0.69 + i * 0.055) * h, y1: (0.74 + i * 0.055) * h, s0: 0.7 - i * 0.13, s1: 0.6 - i * 0.13 })),
      { poly: POLY.hex, y0: 0.91 * h, y1: 1.12 * h, s0: 0.1, s1: 0.01, cap: false },
    ],
    bank: (h) => [{ poly: POLY.rect, y0: 0, y1: 0.86 * h, s0: 1, s1: 1 }, { poly: POLY.rect, y0: 0.86 * h, y1: h, s0: 1, s1: 0.62 }],
    // FDA: a double-helix tower, domes, labs
    helix: (h) => {
      const turns = TAU * 1.25, out = [{ poly: POLY.cyl, y0: 0, y1: 0.1 * h, s0: 1.08, s1: 1.02 }];
      for (const ox of [-0.44, 0.44]) out.push({ poly: POLY.hex, y0: 0, y1: h, s0: 0.34, s1: 0.28, ox0: ox, ox1: ox, r0: 0, r1: turns, steps: 30 });
      for (let k = 1; k < 9; k++) { const y = (k / 9) * h, r = turns * (k / 9); out.push({ poly: rect(0.46, 0.05), y0: y, y1: y + 0.025 * h, r0: r, r1: r, capBot: true }); }
      out.push({ poly: POLY.hex, y0: h, y1: h * 1.08, s0: 0.14, s1: 0.02, cap: false });
      return out;
    },
    biodome: (h) => [{ poly: POLY.cyl, y0: 0, y1: 0.42 * h, s0: 1, s1: 1 }, ...dome(0.42 * h, h, 1)],
    lab: (h) => [{ poly: POLY.rect, y0: 0, y1: 0.62 * h }, { poly: POLY.sq, y0: 0.62 * h, y1: h, s0: 0.42, s1: 0.42, ox0: 0.36, ox1: 0.36 }],
    greenhouse: (h) => [{ poly: POLY.hex, y0: 0, y1: 0.5 * h }, { poly: POLY.hex, y0: 0.5 * h, y1: h, s0: 1, s1: 0.16, cap: false }],
    // index: monuments
    rotunda: (h) => [
      { poly: POLY.cyl, y0: 0, y1: 0.1 * h, s0: 1.12, s1: 1.08 }, ...colonnade(0.1 * h, 0.48 * h, 0.9, 12),
      { poly: POLY.cyl, y0: 0.1 * h, y1: 0.48 * h, s0: 0.72, s1: 0.72 }, { poly: POLY.cyl, y0: 0.48 * h, y1: 0.55 * h, s0: 1.04, s1: 1.0, capBot: true },
      ...dome(0.55 * h, 0.9 * h, 0.86), { poly: POLY.cyl, y0: 0.88 * h, y1: 0.96 * h, s0: 0.14, s1: 0.12 }, { poly: POLY.hex, y0: 0.96 * h, y1: h, s0: 0.08, s1: 0.01, cap: false },
    ],
    temple: (h) => {
      const out = [{ poly: rect(1.1, 0.72), y0: 0, y1: 0.14 * h }];
      for (let i = 0; i < 6; i++) for (const oz of [-0.55, 0.55]) { const ox = -0.85 + i * 0.34; out.push({ poly: POLY.oct, y0: 0.14 * h, y1: 0.74 * h, s0: 0.08, s1: 0.08, ox0: ox, ox1: ox, oz0: oz, oz1: oz, cap: false }); }
      out.push({ poly: rect(0.9, 0.42), y0: 0.14 * h, y1: 0.74 * h, s0: 1, s1: 1 }, { poly: rect(1.08, 0.7), y0: 0.74 * h, y1: 0.86 * h, capBot: true }, { poly: rect(1.08, 0.7), y0: 0.86 * h, y1: h, s0: 1, s1: 0.08, cap: false });
      return out;
    },
    // news: broadcast masts and screen towers
    mast: (h) => [
      { poly: POLY.hex, y0: 0, y1: 0.3 * h, s0: 0.6, s1: 0.42 }, { poly: POLY.hex, y0: 0.3 * h, y1: h, s0: 0.2, s1: 0.06 },
      { poly: POLY.cyl, y0: 0.46 * h, y1: 0.5 * h, s0: 0.78, s1: 0.78, capBot: true }, { poly: POLY.cyl, y0: 0.64 * h, y1: 0.665 * h, s0: 0.54, s1: 0.54, capBot: true },
      { poly: POLY.cyl, y0: 0.8 * h, y1: 0.815 * h, s0: 0.36, s1: 0.36, capBot: true }, { poly: POLY.hex, y0: h, y1: 1.12 * h, s0: 0.05, s1: 0.01, cap: false },
    ],
    billboard: (h) => [{ poly: POLY.sq, y0: 0, y1: 0.72 * h, s0: 0.78, s1: 0.78 }, { poly: rect(1.25, 0.07), y0: 0.72 * h, y1: h, capBot: true }],
    screenwall: (h) => [{ poly: rect(1, 0.26), y0: 0, y1: h }, { poly: POLY.hex, y0: h, y1: h * 1.14, s0: 0.05, s1: 0.01, ox0: 0.7, ox1: 0.7, cap: false }],
  });
  const midOf = (arch) => (h) => ARCH[arch](h);
  /* Each city: colours, ground pattern (style), layout and building families.
     cy/ice: the main tints. fog: haze colour. lot: ground. glass: tower glass. block: [size, spread].
     theta: [base, spread] street angle. park: share of blocks that are parks. dens/hMul: ordinary city density and height. */
  const WORLDS = {
    scan: { name: "Scanner city", short: "Scanner", cy: [0.37, 0.906, 1], ice: [0.91, 0.98, 1], fog: [0.011, 0.036, 0.052], lot: [0.008, 0.024, 0.036], glass: [0.018, 0.05, 0.075],
      style: 0, river: 1, block: [0.66, 0.18], theta: [0, 1.3], park: 0.15, dens: 1, hMul: 1, sats: 1, land: LANDMARKS, first: "needle", mid: MID, plaza: "crown" },
    earnings: { name: "Earnings city", short: "Earnings", cy: [1, 0.76, 0.4], ice: [1, 0.95, 0.84], fog: [0.034, 0.023, 0.011], lot: [0.026, 0.017, 0.008], glass: [0.046, 0.031, 0.015],
      style: 1, river: 0, block: [0.7, 0.06], theta: [0.18, 0], park: 0.12, dens: 0.86, hMul: 1.05, sats: 1.2, land: ["deco", "sunburst", "deco", "bank"], first: "sunburst", mid: ["deco", "bank", "sunburst"].map(midOf).concat(MID.slice(0, 2)), plaza: "deco" },
    fda: { name: "FDA city", short: "FDA", cy: [0.42, 1, 0.66], ice: [0.88, 1, 0.94], fog: [0.008, 0.04, 0.027], lot: [0.006, 0.028, 0.017], glass: [0.012, 0.058, 0.04],
      style: 2, river: 1, block: [0.86, 0.2], theta: [0, 1.7], park: 0.34, dens: 0.72, hMul: 0.42, sats: 0, land: ["helix"], first: "helix", mid: ["biodome", "lab", "greenhouse"].map(midOf), plaza: "biodome" },
    index: { name: "Index city", short: "Index", cy: [0.56, 0.68, 1], ice: [0.97, 0.97, 1], fog: [0.024, 0.028, 0.05], lot: [0.018, 0.022, 0.038], glass: [0.045, 0.05, 0.085],
      style: 3, river: 0, block: [0.9, 0.16], theta: [0, 0], park: 0.26, dens: 0.55, hMul: 0.5, sats: 0, land: ["obelisk", "rotunda", "temple"], first: "obelisk", mid: ["temple", "rotunda"].map(midOf), plaza: "monument" },
    news: { name: "News city", short: "News", cy: [1, 0.34, 0.74], ice: [1, 0.88, 0.95], fog: [0.028, 0.008, 0.022], lot: [0.02, 0.006, 0.015], glass: [0.042, 0.013, 0.031],
      style: 4, river: 1, block: [0.62, 0.1], theta: [0.785, 0.45], park: 0.1, dens: 0.86, hMul: 1.0, sats: 1.1, land: ["mast", "screenwall", "billboard"], first: "mast", mid: ["billboard", "screenwall"].map(midOf).concat(MID.slice(1, 3)), plaza: "mast" },
  };
  const STRAT_WORLD = { earnings: "earnings", fda: "fda", index30: "index" };
  const KIND_LABEL = { topline: "TRIAL READOUTS", approval: "APPROVALS", crl: "FDA REJECTIONS" };
  /* news catalysts: which district each kind of announcement stands in (first match in this order wins) */
  const TYPE_ORDER = ["buyout", "fda_approval", "trial_positive", "trial_negative", "fda_designation", "crypto_treasury", "big_tech", "government",
    "contract", "partnership", "ai", "offering", "reverse_split", "compliance", "earnings", "buyback", "dividend_special"];
  const NEWS_GROUP = { buyout: "BUYOUTS", fda_approval: "FDA & TRIALS", trial_positive: "FDA & TRIALS", trial_negative: "FDA & TRIALS", fda_designation: "FDA & TRIALS",
    crypto_treasury: "AI & CRYPTO", ai: "AI & CRYPTO", big_tech: "CONTRACTS & DEALS", government: "CONTRACTS & DEALS", contract: "CONTRACTS & DEALS",
    partnership: "CONTRACTS & DEALS", offering: "DILUTION & SPLITS", reverse_split: "DILUTION & SPLITS", compliance: "DILUTION & SPLITS",
    earnings: "EARNINGS & OTHER", buyback: "EARNINGS & OTHER", dividend_special: "EARNINGS & OTHER" };
  const TYPE_LABEL = { buyout: "buyout", fda_approval: "FDA approval", trial_positive: "positive trial", trial_negative: "failed trial / CRL",
    fda_designation: "FDA designation", crypto_treasury: "crypto treasury", big_tech: "big-tech name", government: "government", contract: "contract",
    partnership: "partnership", ai: "AI", offering: "offering", reverse_split: "reverse split", compliance: "listing compliance", earnings: "earnings",
    buyback: "buyback", dividend_special: "special dividend" };
  const pct = (x, d = 0) => (x == null ? "n/a" : `${(100 * x).toFixed(d)}%`);
  function runnerNote(r, hot) {
    const kinds = r.types.slice(0, 3).map((k) => TYPE_LABEL[k] || k).join(", ") || "no keyword match";
    const gap = r.gap == null ? "" : ` · ${r.gap >= 0 ? "+" : ""}${(100 * r.gap).toFixed(0)}% vs yesterday's close`;
    const opt = r.options ? "has options" : r.options === false ? "no listed options" : "options unknown";
    const tier = hot != null && (r.p || 0) >= hot ? " · top tier" : "";
    return `${pct(r.p)} chance of a 50%+ run from the open${tier} · ${kinds}${gap} · $${(r.c0 || 0).toFixed(2)} · ${opt} · ${r.title.slice(0, 110)}`;
  }
  function fdaNote(e, days) {
    const what = e.kind === "pdufa" ? `FDA decision (PDUFA) ${e.when}` : `trial readout due ${e.prec === "date" ? e.when : "by " + e.when + " (" + e.prec + ")"}`;
    const odds = e.kind === "pdufa" ? "approved" : "positive";
    const cap = e.cap ? (e.cap >= 1e9 ? `$${(e.cap / 1e9).toFixed(1)}B` : `$${Math.round(e.cap / 1e6)}M`) : "cap n/a";
    const up = e.up_med == null ? "" : ` · good outcome: median ${e.up_med >= 0 ? "+" : ""}${(100 * e.up_med).toFixed(0)}% close, hit 2x ${pct(e.p_double)} / 3x ${pct(e.p_triple)} of the time`;
    const dn = e.down_med == null ? "" : ` · bad: median ${(100 * e.down_med).toFixed(0)}%`;
    const opt = e.options ? "has options" : e.options === false ? "no listed options" : "options unknown";
    return `${what} (in ${days} day${days === 1 ? "" : "s"}) · ${pct(e.p)} ${odds} for ${e.bucket} companies${up}${dn} · ${cap} · ${opt}`;
  }
  const rgbStr = (v) => v.map((x) => Math.round(Math.min(1, x) * 255)).join(",");

  /* What each city shows. Same shape for every city: district names and their stocks, the candidates
     (mid towers), the setups (landmarks, coloured by status) and the plaza. */
  function trackedMap(st, prefer) {
    const m = new Map();
    for (const p of [...(st.picks || []), ...(st.strats || [])]) {
      const cur = m.get(p.ticker);
      if (!cur || (prefer && p.strategy === prefer && cur.strategy !== prefer)) m.set(p.ticker, p);
    }
    return m;
  }
  function specFor(w, st) {
    const uni = st.universe && Object.keys(st.universe).length ? st.universe : null;
    const secOf = new Map();
    if (uni) for (const [s, l] of Object.entries(uni)) for (const t of l) secOf.set(t, s);
    const strats = st.tt ? [] : (st.strats || []);
    if (w === "scan" || st.tt) {
      const radar = [...(st.radar || [])].sort((a, b) => a.rank - b.rank);
      let sectors = uni ? Object.keys(uni).filter((s) => s !== "INDEX") : (st.sectors || []).filter((s) => s !== "INDEX");
      for (const c of radar) if (c.sector !== "INDEX" && !sectors.includes(c.sector)) sectors.push(c.sector);
      if (!sectors.length) sectors = ["MARKET"];
      const members = new Map(sectors.map((s) => [s, []]));
      members.set("INDEX", []);
      if (uni) for (const [s, list] of Object.entries(uni)) for (const t of list) if (members.has(s)) members.get(s).push(t);
      for (const c of radar) { const m = members.get(c.sector) || members.get(sectors[0]); if (!m.includes(c.ticker)) m.push(c.ticker); }
      return { sectors, members, cand: new Map(radar.map((c) => [c.ticker, c])), picks: new Map((st.picks || []).map((p) => [p.ticker, p])), plaza: uni?.INDEX || members.get("INDEX") };
    }
    const cand = new Map(), picks = new Map(), groups = new Map();
    const put = (g, t) => { if (!groups.has(g)) groups.set(g, []); if (!groups.get(g).includes(t)) groups.get(g).push(t); };
    const setup = (p, v, note, g) => { picks.set(p.ticker, p); cand.set(p.ticker, { ticker: p.ticker, rank: picks.size, dir: p.dir || 1, certainty: null, rvol: p.rvol, v, note }); if (g) put(g, p.ticker); };
    let plaza = [], info = "";
    if (w === "earnings") {
      const setups = [...strats, ...(st.picks || [])].filter((p) => p.strategy === "earnings");
      const cal = st.earn_cal || [];
      for (const p of setups) setup(p, 0.78, "earnings-gap setup", "REPORTED TODAY");
      cal.forEach((e, i) => {
        const g = e.group === "today" ? "REPORTED TODAY" : e.group === "recent" ? "LAST WEEK" : "COMING UP";
        put(g, e.ticker);
        const mv = st.earn_moves?.[e.ticker], usual = mv ? ` · usually moves ±${(100 * mv).toFixed(1)}% on earnings (last 8)` : "";
        if (cand.has(e.ticker)) return;
        if (e.group === "upcoming") cand.set(e.ticker, { ticker: e.ticker, rank: 70 + i, dir: 1, certainty: null, v: mv ? Math.min(0.55, 0.08 + mv * 4) : 0.12,
          note: `reports ${e.date}${usual} · buying calls or puts into earnings lost money in testing; the tested setup is the day-1 gap breakout` });
        else cand.set(e.ticker, { ticker: e.ticker, rank: 50 + i, dir: 1, certainty: null, v: e.group === "today" ? 0.5 : Math.max(0.12, 0.4 - Math.abs(e.days) * 0.04),
          note: (e.group === "today" ? "reported since the last close; no gap setup" : `reported ${e.date} · day-2 and multi-day drift showed no edge in the last 12 months`) + usual });
      });
      info = `${setups.length} setup${setups.length === 1 ? "" : "s"} · ${cal.length} reporting this fortnight · upcoming height = usual earnings move`;
    } else if (w === "fda") {
      const setups = strats.filter((p) => p.strategy === "fda");
      for (const p of setups) setup(p, 0.9, "FDA/trial day-1 breakout setup (tested)", "TODAY'S RESULTS");
      const skipped = st.fskip || [];
      skipped.forEach((k, i) => { put("TODAY'S RESULTS", k.ticker); if (!cand.has(k.ticker)) cand.set(k.ticker, { ticker: k.ticker, rank: 80 + i, dir: 1, certainty: null, v: 0.2, note: `result filed today; no setup (${k.why})` }); });
      const today = Date.parse((st.day || new Date().toISOString().slice(0, 10)) + "T00:00:00");
      const cal = (st.fda_cal || []).slice().sort((a, b) => (b.p || 0) - (a.p || 0));
      cal.forEach((e, i) => {
        if (cand.has(e.ticker)) return;
        const days = Math.round((Date.parse(e.when + "T00:00:00") - today) / 864e5);
        const g = days <= 7 ? "THIS WEEK" : days <= 31 ? "NEXT 30 DAYS" : days <= 92 ? "1 TO 3 MONTHS" : "LATER";
        put(g, e.ticker);
        cand.set(e.ticker, { ticker: e.ticker, rank: i + 1, dir: 1, certainty: null, v: 0.06 + 0.9 * (e.p || 0), note: fdaNote(e, days), fda: e });
      });
      for (const t of uni?.HEALTH || []) if (!cand.has(t)) put("BIG PHARMA", t);
      info = `${cal.length} upcoming FDA decisions and readouts · height = measured odds of a good outcome`;
    } else if (w === "index") {
      const setups = strats.filter((p) => p.strategy === "index30");
      for (const p of setups) setup(p, 0.85, "30-minute range setup");
      plaza = uni?.INDEX || ["SPY", "QQQ", "IWM"];
      for (const t of plaza) if (!cand.has(t)) { const r = (st.radar || []).find((c) => c.ticker === t); cand.set(t, { ticker: t, rank: 40, dir: r?.dir || 1, certainty: r?.certainty ?? null, v: 0.45, note: r ? "scanner candidate" : "index ETF" }); }
      if (uni) for (const [s, l] of Object.entries(uni)) if (s !== "INDEX") for (const t of l) put(s, t);
      info = `${setups.length} setup${setups.length === 1 ? "" : "s"} · ${plaza.join(", ")}`;
    } else if (w === "news" && (st.runners || []).length) {
      const rs = st.runners, hot = st.runner_info?.hot;
      const mx = Math.max(0.05, ...rs.map((r) => r.p || 0));
      rs.forEach((r, i) => {
        const t0 = TYPE_ORDER.find((k) => r.types.includes(k));
        const g = NEWS_GROUP[t0] || "OTHER FILINGS";
        put(g, r.ticker);
        cand.set(r.ticker, { ticker: r.ticker, rank: i + 1, dir: 1, certainty: null, v: 0.1 + 0.85 * Math.min(1, (r.p || 0) / mx), note: runnerNote(r, hot), runner: r });
      });
      const uniSet = new Set(secOf.keys());
      for (const it of st.feed || []) for (const t of it.tickers || []) if (uniSet.has(t) && !cand.has(t)) {
        put("BIG NAMES", t);
        cand.set(t, { ticker: t, rank: 500 + cand.size, dir: 1, certainty: null, v: 0.07, note: "in today's headlines · big companies almost never run 50% on news" });
      }
      const nh = hot == null ? 0 : rs.filter((r) => (r.p || 0) >= hot).length;
      info = `${rs.length} catalysts since yesterday's close${hot == null ? "" : ` · ${nh} in the top tier`}`;
    } else if (w === "news") {
      const count = new Map();
      for (const it of st.feed || []) for (const t of it.tickers || []) if (secOf.has(t)) count.set(t, (count.get(t) || 0) + 1);
      const ranked = [...count.entries()].sort((a, b) => b[1] - a[1]), mx = ranked.length ? ranked[0][1] : 1;
      const tr = trackedMap(st);
      ranked.forEach(([t, n], i) => {
        const g = secOf.get(t), p = tr.get(t), v = 0.15 + 0.75 * (Math.log1p(n) / Math.log1p(mx));
        put(g, t);
        if (p) { picks.set(t, p); cand.set(t, { ticker: t, rank: i + 1, dir: p.dir || 1, certainty: p.certainty ?? null, v: Math.max(v, 0.6), note: `${n} headline${n === 1 ? "" : "s"} today · has a setup` }); }
        else cand.set(t, { ticker: t, rank: i + 1, dir: 1, certainty: null, v, note: `${n} headline${n === 1 ? "" : "s"} today` });
      });
      info = `${ranked.length} stocks in today's headlines · not a tested strategy`;
    }
    let sectors = [...groups.keys()];
    if (!sectors.length) sectors = [WORLDS[w].short.toUpperCase()];
    const seen = new Set();
    const members = new Map(sectors.map((s) => [s, (groups.get(s) || []).filter((t) => !seen.has(t) && seen.add(t))]));
    return { sectors, members, cand, picks, plaza, info };
  }

  class Geo {
    constructor() { this.p = []; this.n = []; this.k = []; this.b = []; this.i = []; this.lp = []; this.lb = []; this.lw = []; this.ls = []; }
    vert(p, n, u, v, kind, bid) { this.p.push(p[0], p[1], p[2]); this.n.push(n[0], n[1], n[2]); this.k.push(u, v, kind); this.b.push(bid); return this.p.length / 3 - 1; }
    line(a, b, bid, w, spin = 0) { this.lp.push(a[0], a[1], a[2], b[0], b[1], b[2]); this.lb.push(bid, bid); this.lw.push(w, w); this.ls.push(spin, spin); }
    loop(pts, bid, w, spin = 0) { for (let j = 0; j < pts.length; j++) this.line(pts[j], pts[(j + 1) % pts.length], bid, w, spin); }
  }

  function addSeg(g, b, s, lines = true) {
    const steps = s.steps || 1, poly = s.poly, n = poly.length, rings = [];
    for (let i = 0; i <= steps; i++) {
      const t = i / steps, y = lerp(s.y0, s.y1, t), sc = lerp(s.s0 ?? 1, s.s1 ?? 1, t) * b.fs;
      const r = b.rot + lerp(s.r0 || 0, s.r1 || 0, t), cr = Math.cos(r), sr = Math.sin(r);
      const ox = lerp(s.ox0 || 0, s.ox1 || 0, t) * b.fs, oz = lerp(s.oz0 || 0, s.oz1 || 0, t) * b.fs;
      const pts = [], us = [0];
      for (const [px, pz] of poly) { const lx = px * sc + ox, lz = pz * sc + oz; pts.push([b.x + lx * cr - lz * sr, y, b.z + lx * sr + lz * cr]); }
      for (let j = 0; j < n; j++) us.push(us[j] + Math.hypot(pts[(j + 1) % n][0] - pts[j][0], pts[(j + 1) % n][2] - pts[j][2]));
      rings.push({ pts, us, c: [b.x + ox * cr - oz * sr, y, b.z + ox * sr + oz * cr] });
    }
    for (let i = 0; i < steps; i++) {
      const A = rings[i], B = rings[i + 1];
      const cx = (A.c[0] + B.c[0]) / 2, cz = (A.c[2] + B.c[2]) / 2;
      for (let j = 0; j < n; j++) {
        const j2 = (j + 1) % n, p0 = A.pts[j], p1 = A.pts[j2], p2 = B.pts[j2], p3 = B.pts[j];
        let nr = norm(cross(sub(p1, p0), sub(p3, p0)));
        const mx = (p0[0] + p1[0] + p2[0] + p3[0]) / 4 - cx, mz = (p0[2] + p1[2] + p2[2] + p3[2]) / 4 - cz;
        if (nr[0] * mx + nr[2] * mz < 0) nr = [-nr[0], -nr[1], -nr[2]];
        const v0 = g.vert(p0, nr, A.us[j], p0[1], 0, b.bid), v1 = g.vert(p1, nr, A.us[j + 1], p1[1], 0, b.bid);
        const v2 = g.vert(p2, nr, B.us[j + 1], p2[1], 0, b.bid), v3 = g.vert(p3, nr, B.us[j], p3[1], 0, b.bid);
        g.i.push(v0, v1, v2, v0, v2, v3);
      }
    }
    const cap = (R, up) => {
      const nr = [0, up ? 1 : -1, 0], c0 = g.vert(R.c, nr, 0, R.c[1], 1, b.bid), base = g.p.length / 3;
      for (const p of R.pts) g.vert(p, nr, 0, p[1], 1, b.bid);
      for (let j = 0; j < n; j++) g.i.push(c0, base + j, base + ((j + 1) % n));
    };
    if (s.cap !== false) cap(rings[steps], true);
    if (s.capBot) cap(rings[0], false);
    if (!lines) return;
    const w = b.lw;
    g.loop(rings[steps].pts, b.bid, w);
    if (s.y0 < 0.001 || s.capBot) g.loop(rings[0].pts, b.bid, w * 0.7);
    if (n <= 9) for (let j = 0; j < n; j++) for (let i = 0; i < steps; i++) g.line(rings[i].pts[j], rings[i + 1].pts[j], b.bid, w * 0.75);
  }

  /* districts: a power diagram (uneven cells around the plaza), each with its own street grid */
  function cellOf(x, z) {
    const D = G.districts;
    let b1 = Infinity, b2 = Infinity, i1 = -1, i2 = -1;
    for (let i = 0; i < D.length; i++) {
      const d = D[i], v = (x - d.x) ** 2 + (z - d.z) ** 2 - d.w;
      if (v < b1) { b2 = b1; i2 = i1; b1 = v; i1 = i; } else if (v < b2) { b2 = v; i2 = i; }
    }
    const edge = i2 < 0 ? Infinity : (b2 - b1) / (2 * Math.max(1e-3, Math.hypot(D[i2].x - D[i1].x, D[i2].z - D[i1].z)));
    return [i1, edge];
  }
  /* every whole city block inside one district, nearest downtown first (downtown is a lopsided oval) */
  const blvdD = (x, z) => {
    const r = Math.hypot(x, z), rg = Math.abs(((r / 3.2 + 0.5) % 1) - 0.5) * 3.2, a = Math.atan2(z, x), k = Math.round(a / (TAU / 12));
    return Math.min(rg, r * Math.abs(Math.sin(a - (k * TAU) / 12)));
  };
  function blocksFor(d, i) {
    const out = [], B = d.block, c = Math.cos(d.theta), s = Math.sin(d.theta), W = WORLDS[G.world] || WORLDS.scan;
    const span = Math.ceil((FAR_R + Math.hypot(d.x, d.z)) / B);
    for (let gx = -span; gx < span; gx++) for (let gz = -span; gz < span; gz++) {
      const lx = (gx + 0.5) * B, lz = (gz + 0.5) * B;
      const x = d.x + lx * c - lz * s, z = d.z + lx * s + lz * c, r = Math.hypot(x, z);
      if (r > FAR_R || Math.max(Math.abs(x), Math.abs(z)) < PLAZA + B * 0.55) continue;
      if (W.river && riverD(x, z) < RIVER_W / 2 + B * 0.5) continue;
      if (W.style === 3 && r > PLAZA + 0.5 && blvdD(x, z) < 0.24 + B * 0.42) continue;
      const [ci, edge] = cellOf(x, z);
      if (ci !== i || edge < B * 0.45) continue;
      const ang = Math.atan2(z, x);
      out.push({ x, z, r, gx, gz, de: Math.hypot(x * 0.82, z * 1.18) * (1 + 0.16 * Math.sin(ang * 3 + 1.3)) });
    }
    out.sort((p, q) => p.de - q.de);
    return out;
  }
  /* a plain box for the ordinary city: four walls, a roof, and a roof outline when it's close enough to matter */
  function boxAt(g, bid, x, z, hw, hd, h, rot, line) {
    const c = Math.cos(rot), s = Math.sin(rot);
    const P = [[hw, hd], [-hw, hd], [-hw, -hd], [hw, -hd]].map(([a, b]) => [x + a * c - b * s, 0, z + a * s + b * c]);
    let u = 0;
    for (let j = 0; j < 4; j++) {
      const p = P[j], q = P[(j + 1) % 4], ex = q[0] - p[0], ez = q[2] - p[2], L = Math.hypot(ex, ez) || 1;
      const nr = [ez / L, 0, -ex / L];
      const v0 = g.vert(p, nr, u, 0, 0, bid), v1 = g.vert(q, nr, u + L, 0, 0, bid);
      const v2 = g.vert([q[0], h, q[2]], nr, u + L, h, 0, bid), v3 = g.vert([p[0], h, p[2]], nr, u, h, 0, bid);
      g.i.push(v0, v1, v2, v0, v2, v3);
      u += L;
    }
    const up = [0, 1, 0], c0 = g.vert([x, h, z], up, 0, h, 1, bid), b0 = g.p.length / 3;
    for (const p of P) g.vert([p[0], h, p[2]], up, 0, h, 1, bid);
    for (let j = 0; j < 4; j++) g.i.push(c0, b0 + j, b0 + ((j + 1) % 4));
    if (line) g.loop(P.map((p) => [p[0], h, p[2]]), bid, 0.5);
  }

  function buildCity(st) {
    const now = performance.now(), wid = WORLDS[G.world] ? G.world : "scan", W = WORLDS[wid];
    const spec = specFor(wid, st);
    const { sectors, members, cand } = spec, pickSet = spec.picks;
    const radar = [...cand.values()].sort((a, b) => a.rank - b.rank);
    const sameWorld = G.builtWorld === wid;
    G.builtWorld = wid;
    G.info = { name: W.name, sub: spec.info || "" };
    G.css = { cyan: rgbStr(W.cy), ice: rgbStr(W.ice) };

    // districts: uneven cells scattered around the plaza; bigger sectors get more ground
    const sizes = sectors.map((s) => members.get(s).length), avgSize = sizes.reduce((p, q) => p + q, 0) / sizes.length;
    G.districts = sectors.map((s, i) => {
      const r = rngOf(hash("district:" + (wid === "scan" ? "" : wid) + s));
      const ang = -Math.PI / 2 + (i / sectors.length) * TAU + (r() - 0.5) * (TAU / sectors.length) * 0.6;
      const rad = 2.6 + r() * 3.4;
      return { sector: s, x: Math.cos(ang) * rad, z: Math.sin(ang) * rad, w: clamp((sizes[i] / avgSize - 1) * 3, -2, 4.5),
        theta: W.theta[0] + (r() - 0.5) * W.theta[1], block: W.block[0] + r() * W.block[1], vis: 1, cx: 0, cz: 0, lx: 0, lz: 0, n: 0 };
    });

    const n = radar.length || 1;
    const certs = radar.map((c) => c.certainty).filter((v) => v != null);
    const cmin = certs.length ? Math.min(...certs) : 0, cmax = certs.length ? Math.max(...certs) : 1;
    const score = (c) => {
      if (c.v != null) return c.v;
      const cn = c.certainty == null || cmax - cmin < 1e-6 ? 0.5 : (c.certainty - cmin) / (cmax - cmin);
      const rn = n > 1 ? 1 - (c.rank - 1) / (n - 1) : 1;
      return 0.55 * cn + 0.45 * rn;
    };

    const old = G.byTicker;
    const list = [], g = new Geo();
    const add = (o) => {
      o.bid = list.length;
      const prev = o.ticker && sameWorld ? old.get(o.ticker) : null;
      // same city: what already stood stays up; a new city rises as the camera comes down
      o.born = prev && prev.kind === o.kind ? prev.born : sameWorld && !o.ticker ? now - 5000 : now + (o.delay || 0);
      o.vis = prev ? prev.vis : 1; o.hi = 0;
      list.push(o);
      return o;
    };
    const place = (o, segs) => { for (const s of segs) addSeg(g, o, s, o.kind !== "tree"); };

    let landmarkIdx = 0, firstDone = false;
    const archFor = (c) => {
      if (!firstDone && (wid !== "scan" || c.rank === 1)) { firstDone = true; return W.first; }
      return W.land[landmarkIdx++ % W.land.length];
    };

    // the plaza: the index ETFs around a spinning core
    const idxList = spec.plaza || [], mono = wid === "index";
    idxList.forEach((t, i) => {
      const ang = -Math.PI / 2 + (i * TAU) / Math.max(3, idxList.length), rr = mono ? 0.74 : 0.8, x = Math.cos(ang) * rr, z = Math.sin(ang) * rr;
      const c = cand.get(t), p = pickSet.get(t);
      const v = c ? score(c) : 0;
      const h = mono ? (p ? 4.4 + 2.6 * v : 2.2 + 1.2 * v) : p ? 3.2 + 3.6 * v : c ? 1.4 + 1.4 * v : [2.3, 2.0, 1.6][i % 3];
      const kind = p ? "pick" : c && !mono ? "cand" : mono && c ? "cand" : "index";
      const o = add({ ticker: t, sector: "INDEX", kind, rank: c?.rank, dir: p?.dir || c?.dir || 1, certainty: c?.certainty ?? null, rvol: c?.rvol, note: c?.note, world: wid, x, z, h, fs: mono ? 0.36 : 0.3, rot: ang, lw: 0.9, delay: c ? Math.min(c.rank, 40) * 22 : 200 });
      o.rad = o.fs * 1.05;
      if (mono) place(o, ARCH[["obelisk", "rotunda", "temple"][i % 3]](h));
      else place(o, p ? ARCH.crown(h) : ARCH.crown(h).slice(0, 3));
    });
    const core = add({ ticker: null, sector: "INDEX", kind: "core", x: 0, z: 0, h: 0.5, fs: 0.3, rot: 0, lw: 1, delay: 0 });
    for (let k = 0; k < 3; k++) {
      const rr = 0.32 + k * 0.17, tilt = 0.5 + k * 0.4, pts = [];
      for (let i = 0; i < 40; i++) { const an = (i / 40) * TAU; const x = Math.cos(an) * rr, y = Math.sin(an) * rr; pts.push([x, 0.55 + y * Math.sin(tilt), y * Math.cos(tilt)]); }
      g.loop(pts, core.bid, 1, (k % 2 ? -1 : 1) * (0.5 + k * 0.25));
    }
    addSeg(g, core, { poly: POLY.cyl, y0: 0, y1: 0.06, s0: 1.6, s1: 1.5 }, true);
    const plazaTrees = add({ ticker: null, sector: "INDEX", kind: "tree", x: 0, z: 0, h: 0.42, fs: 0.1, rot: 0, lw: 0, delay: 500 });
    const ed = PLAZA - 0.18;
    for (let k = -6; k <= 6; k++) for (const [x, z] of [[k * ed / 6, -ed], [k * ed / 6, ed], [-ed, k * ed / 6], [ed, k * ed / 6]]) {
      if (Math.abs(k) === 6 && (z === ed || z === -ed) && Math.abs(x) === ed && x !== z && x !== -z) continue;
      addSeg(g, { ...plazaTrees, x, z, fs: 0.07 + hash("pt" + k + x + z) * 0.03 }, { poly: POLY.tree, y0: 0.06, y1: 0.36 + hash("ph" + k + x) * 0.12, s0: 1, s1: 0.04, cap: false }, false);
    }

    // every district: candidates on the blocks nearest downtown, then the rest of its stocks four to a block,
    // then parks and ordinary city out into the haze. A few far-off clusters make a second skyline.
    const sats = [0, 1, 2].map((k) => { const r = rngOf(hash("sat" + wid + k)); const a = r() * TAU, d = 15 + r() * 9; return [Math.cos(a) * d, Math.sin(a) * d, (0.6 + r() * 0.8) * W.sats]; });
    const cars = [];
    const treeIn = (bid0, x, z, size, rnd) => {
      const k = 3 + Math.floor(rnd() * 4);
      for (let q = 0; q < k; q++) {
        const an = rnd() * TAU, rr = Math.sqrt(rnd()) * size * 0.38, th = 0.22 + rnd() * 0.24;
        addSeg(g, { ...bid0, x: x + Math.cos(an) * rr, z: z + Math.sin(an) * rr, fs: 0.06 + rnd() * 0.05 }, { poly: POLY.tree, y0: th * 0.15, y1: th, s0: 1, s1: 0.04, cap: false }, false);
      }
    };
    G.districts.forEach((d, di) => {
      const blocks = blocksFor(d, di);
      const B = d.block, c0 = Math.cos(d.theta), s0 = Math.sin(d.theta), foot = B - AVE;
      const at = (bl, ox, oz) => [bl.x + ox * c0 - oz * s0, bl.z + ox * s0 + oz * c0];
      const tick = members.get(d.sector) || [];
      const cs = tick.filter((t) => cand.has(t)).sort((p, q) => cand.get(p).rank - cand.get(q).rank);
      const rest = tick.filter((t) => !cand.has(t));
      let bi = 0;
      const used = [];
      for (const t of cs) {
        const bl = blocks[bi++]; if (!bl) break; used.push(bl);
        const c = cand.get(t), p = pickSet.get(t), v = score(c);
        const rot = d.theta + (hash(t) < 0.5 ? 0 : Math.PI / 2);
        if (p) {
          const arch = archFor(c);
          const h = 3.1 + 4.1 * v + (arch === W.first ? 1.1 : 0);
          const o = add({ ticker: t, sector: d.sector, kind: "pick", arch, rank: c.rank, dir: p.dir || c.dir, certainty: c.certainty, rvol: c.rvol, note: c.note, world: wid, x: bl.x, z: bl.z, h, fs: Math.min(0.42, foot * 0.5), rot, lw: 1, delay: Math.min(c.rank, 40) * 30 });
          o.rad = o.fs * 1.1; place(o, ARCH[arch](h));
        } else {
          const h = 1.15 + 1.75 * v;
          const o = add({ ticker: t, sector: d.sector, kind: "cand", rank: c.rank, dir: c.dir, certainty: c.certainty, rvol: c.rvol, note: c.note, world: wid, x: bl.x, z: bl.z, h, fs: foot * 0.42, rot, lw: 0.85, delay: 180 + Math.min(c.rank, 60) * 18 });
          o.rad = o.fs; place(o, W.mid[Math.floor(hash(t) * W.mid.length)](h));
        }
      }
      for (let k = 0; k < rest.length; k += 4) {
        const bl = blocks[bi++]; if (!bl) break; used.push(bl);
        for (let q = 0; q < 4 && k + q < rest.length; q++) {
          const t = rest[k + q], rnd = rngOf(hash(t));
          const [x, z] = at(bl, (q % 2 ? 1 : -1) * B / 4, (q < 2 ? -1 : 1) * B / 4);
          const h = (0.28 + rnd() * 0.55) * ({ earnings: 1.5, fda: 0.75, index: 0.65 }[wid] || 1);
          const o = add({ ticker: t, sector: d.sector, kind: "low", world: wid, note: wid === "earnings" ? "reports soon" : null, x, z, h, fs: foot * (0.19 + rnd() * 0.04), rot: d.theta, lw: 0.55, delay: 380 + rnd() * 700 });
          o.rad = o.fs;
          const dd = 0.55 + rnd() * 0.4, pick = rnd();
          if (wid === "fda" && pick < 0.45) place(o, ARCH.biodome(h * 1.3));
          else if (wid === "index" && pick < 0.5) place(o, [{ poly: rect(1.05, dd), y0: 0, y1: h * 0.22 }, { poly: rect(0.84, dd * 0.8), y0: h * 0.22, y1: h }]);
          else place(o, pick < 0.7 ? [{ poly: rect(1, dd), y0: 0, y1: h }] : [{ poly: rect(1, dd), y0: 0, y1: h * 0.6 }, { poly: rect(0.6, dd * 0.7), y0: h * 0.6, y1: h, ox0: -0.25, ox1: -0.25 }]);
        }
      }
      // where the district's stocks are: the camera aims here, and the name sits just outside it
      if (used.length) {
        d.cx = used.reduce((a, b) => a + b.x, 0) / used.length; d.cz = used.reduce((a, b) => a + b.z, 0) / used.length;
        const far = Math.max(...used.map((b) => Math.hypot(b.x - d.cx, b.z - d.cz))), len = Math.hypot(d.cx, d.cz) || 1;
        d.lx = d.cx + (d.cx / len) * (far + 1.4); d.lz = d.cz + (d.cz / len) * (far + 1.4); d.n = used.length;
      } else { d.cx = d.x; d.cz = d.z; d.lx = d.x; d.lz = d.z; d.n = 0; }
      // the rest of the district
      d.park = add({ ticker: null, sector: d.sector, kind: "tree", x: 0, z: 0, h: 0.4, fs: 0.1, rot: 0, lw: 0, delay: 600 });
      const fill = add({ ticker: null, sector: d.sector, kind: "filler", x: 0, z: 0, h: 1, fs: 0.3, rot: 0, lw: 0, delay: 250 });
      for (; bi < blocks.length; bi++) {
        const bl = blocks[bi], rnd = rngOf(hash(d.sector + ":" + bl.gx + ":" + bl.gz)), pr = rnd();
        if ((bl.r < CITY_R && pr < W.park) || pr < 0.04) { treeIn(d.park, bl.x, bl.z, foot, rnd); continue; }
        const dens = (bl.r < 14 ? 0.94 : lerp(0.94, 0.3, (bl.r - 14) / (FAR_R - 14))) * W.dens;
        if (rnd() > dens) continue;
        let hb = (0.14 + Math.pow(rnd(), 2.3) * 1.15 * Math.exp(-Math.max(0, bl.r - 7) / 11)) * W.hMul;
        for (const [sx, sz, kk] of sats) hb *= 1 + 2.6 * kk * Math.exp(-((bl.x - sx) ** 2 + (bl.z - sz) ** 2) / 14);
        const line = bl.r < 17, kind = rnd(), rot = d.theta + (rnd() < 0.5 ? 0 : Math.PI / 2);
        if (wid === "fda" && kind < 0.16 && bl.r < 16) { for (const sg of ARCH.biodome(0.35 + hb)) addSeg(g, { ...fill, x: bl.x, z: bl.z, fs: foot * 0.4, rot: 0, lw: 0.4 }, sg, line); continue; }
        if (wid === "news" && kind < 0.3 && line) g.line([bl.x, hb, bl.z], [bl.x, hb + 0.25 + rnd() * 0.35, bl.z], fill.bid, 0.7);
        if (wid === "earnings" && hb > 0.8 && kind < 0.42) boxAt(g, fill.bid, bl.x, bl.z, foot * 0.28, foot * 0.2, hb * (1.25 + rnd() * 0.3), rot, line);
        if (kind < 0.42) boxAt(g, fill.bid, bl.x, bl.z, foot * 0.46, foot * (0.3 + rnd() * 0.16), hb, rot, line);
        else if (kind < 0.74) for (const sx of [-1, 1]) { const [x, z] = at(bl, sx * B / 4, 0); boxAt(g, fill.bid, x, z, foot * 0.22, foot * (0.34 + rnd() * 0.12), hb * (0.6 + rnd() * 0.7), d.theta, line); }
        else for (let q = 0; q < 4; q++) { if (rnd() < 0.15) continue; const [x, z] = at(bl, (q % 2 ? 1 : -1) * B / 4, (q < 2 ? -1 : 1) * B / 4); boxAt(g, fill.bid, x, z, foot * 0.2, foot * 0.2, hb * (0.4 + rnd() * 0.9), d.theta, line); }
      }
      // cars on this district's streets
      const cr = rngOf(hash("cars:" + d.sector)), near = Math.min(blocks.length, 240);
      for (let k = 0; k < 18 && near; k++) {
        const bl = blocks[Math.floor(Math.pow(cr(), 1.6) * near)];
        const ang = d.theta + (cr() < 0.5 ? 0 : Math.PI / 2), len = (2 + Math.floor(cr() * 4)) * B;
        const [x0, z0] = at(bl, -B / 2, -B / 2), x1 = x0 + Math.cos(ang) * len, z1 = z0 + Math.sin(ang) * len;
        if (cellOf(x1, z1)[0] !== di || (W.river && riverD(x1, z1) < RIVER_W)) continue;
        cars.push([x0, z0, ang, cr(), (cr() < 0.5 ? 1 : -1) * (0.3 + cr() * 0.25) / len, len]);
      }
    });
    // trees along both banks of the river
    for (let x = -24; W.river && x < 24; x += 0.36) {
      const zc = riverZ(x), dz = riverDZ(x), nl = Math.sqrt(1 + dz * dz);
      for (const side of [-1, 1]) {
        if (hash("bank" + x.toFixed(2) + side) < 0.22) continue;
        const off = side * (RIVER_W / 2 + 0.2 + hash("bo" + x.toFixed(2) + side) * 0.08), tx = x - (dz / nl) * off, tz = zc + off / nl;
        if (Math.max(Math.abs(tx), Math.abs(tz)) < PLAZA + 0.2) continue;
        const ci = cellOf(tx, tz)[0], d = G.districts[ci];
        if (!d?.park) continue;
        const th = 0.24 + hash("bh" + x.toFixed(2) + side) * 0.2;
        addSeg(g, { ...d.park, x: tx, z: tz, fs: 0.07 + hash("bf" + x.toFixed(2)) * 0.04 }, { poly: POLY.tree, y0: th * 0.15, y1: th, s0: 1, s1: 0.04, cap: false }, false);
      }
    }
    G.bld = list;
    G.byTicker = new Map(list.filter((o) => o.ticker).map((o) => [o.ticker, o]));
    // where a strategy city's story is: its setups first, then its named towers
    const named = list.filter((o) => o.kind === "pick").length ? list.filter((o) => o.kind === "pick") : list.filter((o) => o.kind === "cand");
    if (wid !== "scan" && named.length) {
      const cx = named.reduce((a, o) => a + o.x, 0) / named.length, cz = named.reduce((a, o) => a + o.z, 0) / named.length;
      const all = list.filter((o) => o.kind === "pick" || o.kind === "cand");
      const rad = Math.max(1.2, ...all.map((o) => Math.hypot(o.x - cx, o.z - cz)));
      const top = Math.max(...named.map((o) => o.h));
      G.frame = { x: cx * 0.85, z: cz * 0.85, y: Math.min(2.2, 0.9 + top * 0.18), zoom: clamp((Math.min(rad, 6) + 3) / 8.5, 0.55, 1), yaw: Math.atan2(cx, cz) };
    } else G.frame = null;
    G.nb = list.length;

    // GPU buffers
    dropVao(VAO.bld); dropVao(VAO.lin); dropVao(VAO.pts); dropVao(VAO.beam);
    VAO.bld = makeVao([[0, 3, new Float32Array(g.p)], [1, 3, new Float32Array(g.n)], [2, 3, new Float32Array(g.k)], [3, 1, new Float32Array(g.b)]], new Uint32Array(g.i));
    VAO.lin = makeVao([[0, 3, new Float32Array(g.lp)], [1, 1, new Float32Array(g.lb)], [2, 1, new Float32Array(g.lw)], [3, 1, new Float32Array(g.ls)]]);
    const pp = [], pt = [], pb = [];
    const pushPt = (p, t, b) => { pp.push(...p); pt.push(...t); pb.push(b); };
    for (const [x0, z0, ang, ph, sp, len] of cars) pushPt([x0, z0, ang], [0, ph, sp, len], 0);
    for (let i = 0; i < 320; i++) { const r = Math.sqrt(Math.random()) * 15, an = Math.random() * TAU; pushPt([Math.cos(an) * r, Math.random(), Math.sin(an) * r], [2, 0, 0.012 + Math.random() * 0.03, 0.035 + Math.random() * 0.05], 0); }
    for (const o of list) if (o.kind === "pick" || o.kind === "cand") pushPt([o.x, o.h + 0.08, o.z], [3, hash(o.ticker), 0, o.kind === "pick" ? 0.16 : 0.1], o.bid);
    VAO.pts = makeVao([[0, 3, new Float32Array(pp)], [1, 4, new Float32Array(pt)], [2, 1, new Float32Array(pb)]]);
    const bb = [], bc = [], bi = [];
    for (const o of list) if (o.kind === "pick") for (const [cx, cy] of [[-1, 0], [1, 0], [1, 1], [-1, 0], [1, 1], [-1, 1]]) { bb.push(o.x, o.h, o.z); bc.push(cx, cy); bi.push(o.bid); }
    VAO.beam = makeVao([[0, 3, new Float32Array(bb.length ? bb : [0, 0, 0])], [1, 2, new Float32Array(bc.length ? bc : [0, 0])], [2, 1, new Float32Array(bi.length ? bi : [0])]]);
    VAO.beam.n = bi.length;

    G.dataW = 256; while (G.dataW < list.length) G.dataW *= 2;
    G.data = new Float32Array(G.dataW * 2 * 4);
    if (dataTex) gl.deleteTexture(dataTex);
    dataTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, dataTex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, G.dataW, 2);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    G.ladderKey = "";
  }

  function sync() {
    if (!G.ok) return;
    const st = G.opts.getState();
    const uni = st.universe ? Object.entries(st.universe).map(([s, l]) => s + l.length).join() : "";
    const key = keyFor(st, uni);
    if (key === G.syncKey || G.fly) return;
    const now = performance.now();
    // the news city follows the wire; rebuild it at most every 20 seconds
    if (G.world === "news" && G.lastBuild && now - G.lastBuild < 20000 && G.syncKey.startsWith("news|")) { clearTimeout(G.syncT); G.syncT = setTimeout(sync, 20000 - (now - G.lastBuild)); return; }
    G.syncKey = key;
    G.lastBuild = now;
    buildCity(st);
    if (G.route.page !== "command") view(G.route);
  }
  function keyFor(st, uni) {
    const w = st.tt ? "scan" : G.world;
    let k = w + "|" + (st.radar || []).map((c) => c.ticker + c.rank).join() + "|" + (st.picks || []).map((p) => p.ticker + (p.strategy || "")).join() + "|" + uni + "|" + (st.sectors || []).join() + "|" + !!st.tt;
    if (w === "earnings") k += "|" + (st.earn_cal || []).map((e) => e.ticker + e.group).join() + (st.strats || []).filter((p) => p.strategy === "earnings").map((p) => p.ticker).join();
    if (w === "fda") k += "|" + (st.strats || []).filter((p) => p.strategy === "fda").map((p) => p.ticker).join() + (st.fskip || []).map((x) => x.ticker).join() + "|" + (st.fda_cal || []).map((e) => e.ticker + e.when).join();
    if (w === "index") k += "|" + (st.strats || []).filter((p) => p.strategy === "index30").map((p) => p.ticker).join();
    if (w === "news" && (st.runners || []).length) k += "|" + st.runners.map((r) => r.ticker + Math.round(20 * (r.p || 0))).join();
    else if (w === "news") { const c = new Map(); for (const it of st.feed || []) for (const t of it.tickers || []) c.set(t, (c.get(t) || 0) + 1); k += "|" + [...c.entries()].map(([t, n]) => t + Math.round(Math.log2(n + 1))).sort().join(); }
    return k;
  }
  /* which city a ticker stands in: its strategy's city first, then the scanner's, then any */
  function worldFor(t, st) {
    const tr = trackedMap(st).get(t), order = [STRAT_WORLD[tr?.strategy], "scan", "earnings", "fda", "index", "news"].filter(Boolean);
    for (const w of order) {
      const sp = specFor(w, st);
      if ((sp.plaza || []).includes(t)) return w;
      for (const l of sp.members.values()) if (l.includes(t)) return w;
    }
    return null;
  }
  /* fly to another city: up through the haze, swap, then down into the new one */
  function fly(id, opts = {}) {
    if (!WORLDS[id]) return;
    if (G.fly) { if (!G.fly.swapped) G.fly.to = id; else G.fly.next = id; return; }
    if (id === G.world) return;
    if (!G.ok || reduced || opts.instant) { G.world = id; arrive(); return; }
    G.fly = { to: id, t0: performance.now(), swapped: false };
    G.hover = null; if (G.tipEl) G.tipEl.hidden = true;
    CAM.zoom.set(3.4); CAM.el.set(1.32); CAM.dim.set(0.3); CAM.yaw.set(CAM.yaw.t + 0.7);
    G.opts.onWorld?.(id, "leaving");
  }
  function arrive() {
    const W = WORLDS[G.world], st = G.opts.getState();
    FOG_T.set(G.world === "scan" ? SKY[G.sky] || SKY.calm : W.fog);
    G.syncKey = keyFor(st, st.universe ? Object.entries(st.universe).map(([s, l]) => s + l.length).join() : "");
    G.lastBuild = performance.now();
    buildCity(st);
    G.card = { t0: performance.now(), name: G.info.name, sub: G.info.sub };
    if (reduced || !G.fly) { for (const k in PALV) PALV[k].set(W[k]); FOG_C.set(FOG_T); }
    view(G.route);
    G.opts.onWorld?.(G.world, "arrived");
  }
  function stepFly(now, dt) {
    // colours ease toward the active city
    const W = WORLDS[G.world] || WORLDS.scan, k = Math.min(1, dt * 2.4);
    for (const key in PALV) for (let i = 0; i < 3; i++) PALV[key][i] += (W[key][i] - PALV[key][i]) * k;
    const f = G.fly;
    if (!f) return;
    const t = now - f.t0;
    // swap once the camera is high enough (or after a while on a slow machine)
    if (!f.swapped && (CAM.zoom.v > 2.75 || t > 1800)) {
      f.swapped = true; f.ts = now;
      G.world = f.to;
      // arrive from high above the new city, still turning the same way
      CAM.tx.snap(0); CAM.ty.snap(1.1); CAM.tz.snap(0.3);
      CAM.zoom.snap(3.6); CAM.el.snap(1.3); CAM.yaw.snap(CAM.yaw.v + 0.5);
      arrive();
      CAM.dim.set(1);
    }
    if (f.swapped && ((now - f.ts > 1400 && CAM.zoom.v < 1.6) || now - f.ts > 5000)) { G.fly = null; if (f.next && f.next !== G.world) fly(f.next); }
  }

  /* ------------------------------------------------------------ views */
  const districtOf = (sec) => G.districts.find((d) => d.sector === sec);
  function districtAt(x, z) {
    if (Math.max(Math.abs(x), Math.abs(z)) < PLAZA) return "INDEX";
    if (!G.districts.length || Math.hypot(x, z) > FAR_R + 8) return null;
    return G.districts[cellOf(x, z)[0]]?.sector || null;
  }
  function baseDist() { return (((G.h / 2) / Math.tan(FOV / 2)) * R_TABLE) / Math.max(40, CAM.rp.t); }

  function view(route) {
    const keep = G.keepCam; G.keepCam = false;
    if (!keep) G.userMoved = false;
    G.route = route;
    const a = G.opts.areaFor(route);
    G.area = a;
    G.blocked = G.opts.blocked ? G.opts.blocked(route) : [];
    const cx = a.x + a.w / 2, cy = a.y + a.h / 2;
    CAM.cx.set(cx); CAM.cy.set(cy);
    CAM.xr.set(route.page === "ticker" ? 1 : 0);
    switch (route.page) {
      case "wire":
      case "history":
      case "premarket":
        CAM.rp.set(Math.min(a.w * 0.4, a.h * 0.44)); CAM.dim.set(0.6); G.auto = 0.03;
        if (!keep) { CAM.zoom.set(1); CAM.tx.set(0); CAM.ty.set(0); CAM.tz.set(0); CAM.el.set(0.55); }
        break;
      case "jarvis":
        CAM.rp.set(Math.min(a.w * 0.42, a.h * 0.46)); CAM.dim.set(1); G.auto = 0.03;
        if (!keep) { CAM.zoom.set(1); CAM.tx.set(0); CAM.ty.set(1.1); CAM.tz.set(0); CAM.el.set(0.5); }
        break;
      case "sector": {
        CAM.rp.set(Math.min(a.w * 0.42, a.h * 0.44)); CAM.dim.set(1); G.auto = 0;
        if (keep) { if (CAM.zoom.t > 0.6) CAM.zoom.set(0.55); break; }
        if (route.sector === "INDEX") { CAM.tx.set(0); CAM.ty.set(0); CAM.tz.set(0); CAM.zoom.set(0.34); CAM.el.set(0.6); break; }
        const d = districtOf(route.sector);
        if (!d) break;
        CAM.tx.set(d.cx); CAM.ty.set(0.6); CAM.tz.set(d.cz);
        CAM.yaw.set(nearestAngle(Math.atan2(d.cx, d.cz), CAM.yaw.v));
        CAM.el.set(0.56); CAM.zoom.set(0.66);
        break;
      }
      case "ticker": {
        CAM.rp.set(Math.min(a.w, a.h) * 0.42); CAM.dim.set(1); G.auto = 0.06;
        if (!G.fly && !G.byTicker.has(route.ticker)) { const w = worldFor(route.ticker, G.opts.getState()); if (w && w !== G.world) { fly(w); break; } }
        const b = G.byTicker.get(route.ticker);
        if (b) {
          CAM.tx.set(b.x); CAM.ty.set(b.h * 0.5); CAM.tz.set(b.z);
          const f = (G.h / 2) / Math.tan(FOV / 2);
          const want = (f * (b.h * 1.25 + 1.2)) / Math.max(220, a.h);
          CAM.zoom.set(want / baseDist());
          CAM.yaw.set(nearestAngle(Math.atan2(b.x, b.z) + 0.5, CAM.yaw.v));
          CAM.el.set(0.3);
        } else { CAM.zoom.set(0.5); }
        break;
      }
      default:
        CAM.rp.set(Math.max(80, Math.min(a.w * 0.45, a.h * 0.56))); CAM.dim.set(1); G.auto = 0.035;
        if (!keep && G.world !== "scan" && G.frame) {
          const f = G.frame;
          CAM.zoom.set(f.zoom); CAM.tx.set(f.x); CAM.ty.set(f.y); CAM.tz.set(f.z); CAM.el.set(0.4);
          if (Math.hypot(f.x, f.z) > 0.8) CAM.yaw.set(nearestAngle(f.yaw + 0.55, CAM.yaw.v));
        } else if (!keep) { CAM.zoom.set(1); CAM.tx.set(0); CAM.ty.set(1.1); CAM.tz.set(0.3); CAM.el.set(0.52); }
    }
  }

  /* ------------------------------------------------------------ the price ladder inside a tower */
  function ladderFor(b, st) {
    const t = b.ticker, p = (st.picks || []).find((x) => x.ticker === t);
    const d = st.detail && st.detail.ticker === t ? st.detail : null;
    const lv = p?.levels || d?.options || {};
    const bars = d?.bars || [];
    const last = p?.last ?? (bars.length ? bars[bars.length - 1][4] : lv.spot ?? null);
    const core = [last, p?.entry, p?.stop, p?.target];
    let hi = -Infinity, lo = Infinity;
    for (const bar of bars) { hi = Math.max(hi, bar[2]); lo = Math.min(lo, bar[3]); }
    for (const v of core) if (v != null && isFinite(v)) { hi = Math.max(hi, v); lo = Math.min(lo, v); }
    if (!isFinite(hi) || !isFinite(lo)) return null;
    if (hi - lo < 1e-6) { hi += 0.5; lo -= 0.5; }
    const span = hi - lo;
    const items = [];
    if (p) {
      items.push({ label: "Target", v: p.target, col: "amber" }, { label: "Trigger", v: p.entry, col: "cyan" }, { label: "Stop", v: p.stop, col: "coral" });
    }
    if (bars.length) items.push({ label: "Day high", v: Math.max(...bars.map((x) => x[2])), col: "text", faint: true }, { label: "Day low", v: Math.min(...bars.map((x) => x[3])), col: "text", faint: true });
    for (const [k, label, col] of [["call_wall", "Call wall", "mint"], ["put_wall", "Put wall", "coral"], ["gamma_flip", "Gamma flip", "ice"]]) {
      const v = lv[k];
      if (v != null && isFinite(v) && v > lo - span * 0.9 && v < hi + span * 0.9) { items.push({ label, v, col, ring: true }); hi = Math.max(hi, v); lo = Math.min(lo, v); }
    }
    const pad = (hi - lo) * 0.08;
    return { items, last, lo: lo - pad, hi: hi + pad };
  }
  const yOf = (b, L, v) => b.h * 0.05 + ((v - L.lo) / (L.hi - L.lo)) * b.h * 0.9;

  function buildLadder(b, L) {
    const pos = [], col = [], mv = [];
    const tri = [], lines = [];
    const ringPts = (r, y, n = 40) => Array.from({ length: n }, (_, i) => { const a = (i / n) * TAU; return [b.x + Math.cos(a) * r, y, b.z + Math.sin(a) * r]; });
    const C = (k) => (k === "text" ? [0.66, 0.78, 0.84] : COL[k]);
    const fill = (pts, c, a, move = 0) => { const ctr = [b.x, pts[0][1], b.z]; for (let j = 0; j < pts.length; j++) tri.push([ctr, pts[j], pts[(j + 1) % pts.length], c, a, move]); };
    const loop = (pts, c, a, move = 0, dashed = false) => { for (let j = 0; j < pts.length; j++) if (!dashed || j % 2 === 0) lines.push([pts[j], pts[(j + 1) % pts.length], c, a, move]); };
    const R = b.rad * 1.12;
    for (const it of L.items) {
      const y = yOf(b, L, it.v), c = C(it.col);
      if (it.ring) { loop(ringPts(b.rad * 2.1, y, 64), c, 0.9, 0, it.col === "ice"); loop(ringPts(b.rad * 2.25, y, 64), c, 0.25); }
      else { fill(ringPts(R, y), c, it.faint ? 0.05 : 0.16); loop(ringPts(R, y), c, it.faint ? 0.35 : 1); }
    }
    if (L.last != null) { const pts = ringPts(R * 1.05, 0); fill(pts, COL.ice, 0.28, 1); loop(pts, COL.ice, 1.3, 1); loop(ringPts(R * 1.3, 0), COL.ice, 0.4, 1); }
    lines.push([[b.x, 0, b.z], [b.x, b.h * 1.02, b.z], COL.cyan, 0.35, 0]);
    for (let f = 1; f < 18; f++) loop(ringPts(R * 0.98, (b.h * f) / 18, 24), COL.cyan, 0.07);
    const push = (p, c, a, m) => { pos.push(p[0], p[1], p[2]); col.push(c[0], c[1], c[2], a); mv.push(m); };
    for (const [p0, p1, p2, c, a, m] of tri) { push(p0, c, a, m); push(p1, c, a, m); push(p2, c, a, m); }
    const nTri = pos.length / 3;
    for (const [p0, p1, c, a, m] of lines) { push(p0, c, a, m); push(p1, c, a, m); }
    dropVao(VAO.fx);
    VAO.fx = makeVao([[0, 3, new Float32Array(pos)], [1, 4, new Float32Array(col)], [2, 1, new Float32Array(mv)]]);
    VAO.fx.tri = nTri; VAO.fx.lines = pos.length / 3 - nTri;
  }

  /* ------------------------------------------------------------ per-frame building state */
  const CODE = { armed: 2, triggered: 3, win: 4, loss: 5, timeout: 6, no_trigger: 6 };
  function updateData(now, dt) {
    const st = G.opts.getState();
    const picks = st.tt ? new Map((st.picks || []).map((p) => [p.ticker, p])) : trackedMap(st, Object.keys(STRAT_WORLD).find((k) => STRAT_WORLD[k] === G.world));
    const page = G.route.page, D = G.data, W = G.dataW;
    const flashT = now - 1400;
    const fb = page === "ticker" ? G.byTicker.get(G.route.ticker) : null;
    const occ = fb ? { ex: V.eye[0], ez: V.eye[2], dx: fb.x - V.eye[0], dz: fb.z - V.eye[2], pad: fb.rad * 1.6 + 0.25 } : null;
    if (occ) occ.l2 = occ.dx * occ.dx + occ.dz * occ.dz || 1;
    for (const b of G.bld) {
      let code = b.kind === "low" ? 0 : b.kind === "tree" ? 7 : b.kind === "core" ? 9 : b.kind === "index" ? 8 : b.kind === "filler" ? 10 : 1;
      const p = b.ticker ? picks.get(b.ticker) : null;
      if (p && (b.kind === "pick" || b.kind === "cand")) code = CODE[p.status] ?? 2;
      let vt = 1;
      if (page === "sector") vt = b.sector === G.route.sector ? 1 : 0.32;
      else if (page === "ticker") vt = b.ticker === G.route.ticker ? 1 : 0.22;
      b.vis += (vt - b.vis) * Math.min(1, dt * 5);
      let hi = 0;
      if (G.hover === b) hi = 1;
      else if (b.ticker && b.ticker === st.focus && page === "command") hi = 0.55;
      const sh = G.shocks.find((s) => s.ticker === b.ticker && s.born > flashT);
      if (sh) hi = Math.max(hi, 1 - (now - sh.born) / 1400);
      b.hi += (hi - b.hi) * Math.min(1, dt * 10);
      let xr = page === "ticker" && b.ticker === G.route.ticker ? CAM.xr.v : 0;
      if (page === "ticker" && !xr && b.kind !== "tree" && occ) {
        const px = b.x - occ.ex, pz = b.z - occ.ez, t = (px * occ.dx + pz * occ.dz) / occ.l2;
        if (t > -0.05 && t < 1.04) { const qx = px - occ.dx * t, qz = pz - occ.dz * t; if (Math.hypot(qx, qz) < (b.rad || b.fs) + occ.pad) xr = CAM.xr.v * 0.92; }
      }
      const grow = reduced ? 1 : easeOut(clamp((now - b.born) / 900, 0, 1));
      const i = b.bid * 4, j = (W + b.bid) * 4;
      D[i] = code; D[i + 1] = b.hi; D[i + 2] = b.vis; D[i + 3] = xr > 0.004 ? xr : 0;
      D[j] = b.h; D[j + 1] = grow; D[j + 2] = (b.bid * 0.6180339) % 1; D[j + 3] = (b.dir ?? 1) > 0 ? 1 : -1;
    }
    gl.bindTexture(gl.TEXTURE_2D, dataTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, W, 2, gl.RGBA, gl.FLOAT, D);
    for (const w of G.districts) {
      let vt = 1;
      if (page === "sector") vt = w.sector === G.route.sector ? 1 : 0.35;
      else if (page === "ticker") vt = 0.45;
      w.vis += (vt - w.vis) * Math.min(1, dt * 5);
    }
    const pv = page === "sector" ? (G.route.sector === "INDEX" ? 1 : 0.35) : page === "ticker" ? 0.45 : 1;
    G.plazaVis += (pv - G.plazaVis) * Math.min(1, dt * 5);
  }

  /* ------------------------------------------------------------ camera and drawing */
  function updateCamera(dt, t) {
    const page = G.route.page;
    if (!reduced && !G.drag && G.auto && t - G.lastInteract > 4000) CAM.yaw.set(CAM.yaw.t + G.auto * dt);
    stepKeys(dt);
    for (const k in CAM) CAM[k].step(dt);
    if (reduced) for (const k in CAM) CAM[k].snap(CAM[k].t);
    G.glow.set(G.mood === "think" ? 1.4 : G.mood === "talk" ? 1.2 : 1);
    G.glow.step(dt);
    const par = page === "ticker" ? 0.05 : 0.12;
    const yaw = CAM.yaw.v + P.x * par, el = clamp(CAM.el.v - P.y * 0.035, 0.05, 1.45);
    V.f = (G.h / 2) / Math.tan(FOV / 2);
    const d = baseDist() * CAM.zoom.v * (CAM.rp.t / Math.max(40, CAM.rp.v));
    const tg = [CAM.tx.v, CAM.ty.v, CAM.tz.v], ce = Math.cos(el);
    V.eye = [tg[0] + d * ce * Math.sin(yaw), tg[1] + d * Math.sin(el), tg[2] + d * ce * Math.cos(yaw)];
    V.fwd = norm(sub(tg, V.eye)); V.right = norm(cross(V.fwd, [0, 1, 0])); V.up = cross(V.right, V.fwd);
    V.cx = CAM.cx.v; V.cy = CAM.cy.v; V.dist = d;
    V.near = Math.max(0.03, d * 0.02); V.far = d + 160;
    const { right: r, up: u, fwd: f, eye: e } = V;
    const view = [r[0], u[0], -f[0], 0, r[1], u[1], -f[1], 0, r[2], u[2], -f[2], 0, -dot(r, e), -dot(u, e), dot(f, e), 1];
    const w = G.w, h = G.h, n = V.near, fa = V.far;
    const pr = [(2 * V.f) / w, 0, 0, 0, 0, (2 * V.f) / h, 0, 0, 1 - (2 * V.cx) / w, (2 * V.cy) / h - 1, -(fa + n) / (fa - n), -1, 0, 0, (-2 * fa * n) / (fa - n), 0];
    for (let c = 0; c < 4; c++) for (let r2 = 0; r2 < 4; r2++) { let s = 0; for (let k = 0; k < 4; k++) s += pr[k * 4 + r2] * view[c * 4 + k]; V.vp[c * 4 + r2] = s; }
  }

  function draw(t, dt) {
    { const k = Math.min(1, dt * 1.6); for (let i = 0; i < 3; i++) FOG_C[i] += (FOG_T[i] - FOG_C[i]) * k; }
    const now = performance.now(), time = (now - G.t0) / 1000;
    stepFly(now, dt);
    updateCamera(dt, t);
    const pal = (uu) => { if (uu.uCY) gl.uniform3fv(uu.uCY, PALV.cy); if (uu.uICE) gl.uniform3fv(uu.uICE, PALV.ice); return uu; };
    const WS = WORLDS[G.world] || WORLDS.scan;
    updateData(now, dt);
    const st = G.opts.getState();
    const page = G.route.page;
    const dim = clamp(CAM.dim.v, 0.2, 1.2) * G.glow.v;
    const W = FB.ms.w, H = FB.ms.h;

    // the ladder inside the focused tower
    let fb = null;
    if (page === "ticker") {
      fb = G.byTicker.get(G.route.ticker);
      if (fb) {
        const L = ladderFor(fb, st);
        const key = fb.ticker + "|" + (L ? L.items.map((x) => x.label + x.v).join() + L.lo + L.hi : "none") + fb.h;
        if (key !== G.ladderKey) { G.ladderKey = key; G.ladder = L; if (L) buildLadder(fb, L); else { dropVao(VAO.fx); VAO.fx = null; } }
        if (G.ladder && G.ladder.last != null) G.elev.set(yOf(fb, G.ladder, G.ladder.last));
      }
    }
    G.elev.step(dt);

    gl.bindFramebuffer(gl.FRAMEBUFFER, FB.ms.f);
    gl.viewport(0, 0, W, H);
    gl.clearColor(0, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.disable(gl.DEPTH_TEST); gl.depthMask(false); gl.disable(gl.BLEND);
    gl.bindVertexArray(VAO.full);
    let u = use(PR.bg);
    gl.uniform2f(u.uC, V.cx / G.w, 1 - V.cy / G.h); gl.uniform2f(u.uRes, G.w, G.h);
    gl.uniform1f(u.uR, Math.max(120, CAM.rp.v * 1.3)); gl.uniform1f(u.uDim, dim);
    const fl = norm([V.fwd[0], 0, V.fwd[2]]), fd = dot(fl, V.fwd), hzY = fd > 0.05 ? V.cy - (V.f * dot(fl, V.up)) / fd : -1e5;
    gl.uniform1f(u.uHz, 1 - hzY / G.h); gl.uniform3fv(u.uFogC, FOG_C);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    const fogP = [V.dist * 0.7, 1 / (V.dist * 0.36 + 5)];

    gl.enable(gl.DEPTH_TEST); gl.depthMask(true); gl.depthFunc(gl.LEQUAL);
    // table
    u = pal(use(PR.gnd));
    gl.uniform1f(u.uRiver, WS.river); gl.uniform1f(u.uStyle, WS.style); gl.uniform3fv(u.uLot, PALV.lot);
    gl.uniformMatrix4fv(u.uVP, false, V.vp);
    gl.uniform1f(u.uTime, time); gl.uniform1f(u.uDim, dim); gl.uniform1f(u.uScan, reduced ? -99 : ((time * 2.4) % 80) - 40);
    gl.uniform3fv(u.uEye, V.eye); gl.uniform3fv(u.uFogC, FOG_C); gl.uniform2fv(u.uFogP, fogP);
    const dv = new Float32Array(48), ev = new Float32Array(48);
    G.districts.slice(0, 12).forEach((d, i) => { dv.set([d.x, d.z, d.w, d.theta], i * 4); ev.set([d.block, d.vis, G.hoverWedge === i ? 1 : 0, 0], i * 4); });
    gl.uniform4fv(u.uD, dv); gl.uniform4fv(u.uE, ev); gl.uniform1i(u.uND, Math.min(12, G.districts.length));
    gl.uniform2f(u.uPlaza, G.plazaVis, G.hoverWedge === -1 ? 1 : 0);
    const foc = page === "command" ? G.byTicker.get(st.focus) : page === "ticker" ? fb : null;
    gl.uniform4f(u.uFocus, foc ? foc.x : 0, foc ? foc.z : 0, foc ? foc.rad * 1.9 : 0, foc ? 1 : 0);
    const hv = G.hover;
    gl.uniform4f(u.uHov, hv ? hv.x : 0, hv ? hv.z : 0, hv ? hv.rad : 0, hv ? 1 : 0);
    const sh = new Float32Array(24);
    G.shocks.slice(-6).forEach((s, i) => { const b = G.byTicker.get(s.ticker); if (!b) return; sh[i * 4] = b.x; sh[i * 4 + 1] = b.z; sh[i * 4 + 2] = (s.born - G.t0) / 1000; sh[i * 4 + 3] = s.kind; });
    gl.uniform4fv(u.uShock, sh);
    gl.bindVertexArray(VAO.gnd.v);
    gl.drawElements(gl.TRIANGLES, VAO.gnd.n, gl.UNSIGNED_INT, 0);

    if (VAO.bld) {
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, dataTex);
      // buildings
      gl.enable(gl.POLYGON_OFFSET_FILL); gl.polygonOffset(1, 1);
      u = pal(use(PR.bld));
      gl.uniform3fv(u.uGlass, PALV.glass);
      gl.uniformMatrix4fv(u.uVP, false, V.vp); gl.uniform1i(u.uData, 0); gl.uniform1i(u.uPass, 0);
      gl.uniform3fv(u.uEye, V.eye); gl.uniform1f(u.uTime, time); gl.uniform1f(u.uDim, dim); gl.uniform1f(u.uGlow, G.glow.v);
      gl.uniform3fv(u.uFogC, FOG_C); gl.uniform2fv(u.uFogP, fogP);
      gl.bindVertexArray(VAO.bld.v);
      gl.drawElements(gl.TRIANGLES, VAO.bld.n, gl.UNSIGNED_INT, 0);
      gl.disable(gl.POLYGON_OFFSET_FILL);

      gl.enable(gl.BLEND); gl.depthMask(false);
      // the ladder, then the see-through shell of the tower we're inside
      if (fb && VAO.fx && CAM.xr.v > 0.02) {
        gl.blendFunc(gl.ONE, gl.ONE);
        u = use(PR.fx);
        gl.uniformMatrix4fv(u.uVP, false, V.vp); gl.uniform1f(u.uLift, G.elev.v); gl.uniform1f(u.uK, CAM.xr.v * 1.4 * dim);
        gl.bindVertexArray(VAO.fx.v);
        gl.drawArrays(gl.TRIANGLES, 0, VAO.fx.tri);
        gl.drawArrays(gl.LINES, VAO.fx.tri, VAO.fx.lines);
      }
      if (page === "ticker" || CAM.xr.v > 0.01) {
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        u = use(PR.bld);
        gl.uniform1i(u.uPass, 1);
        gl.bindVertexArray(VAO.bld.v);
        gl.drawElements(gl.TRIANGLES, VAO.bld.n, gl.UNSIGNED_INT, 0);
      }
      gl.blendFunc(gl.ONE, gl.ONE);
      // edges
      u = pal(use(PR.lin));
      gl.uniformMatrix4fv(u.uVP, false, V.vp); gl.uniform1i(u.uData, 0); gl.uniform1f(u.uTime, reduced ? 0 : time); gl.uniform1f(u.uDim, dim);
      gl.uniform3fv(u.uEye, V.eye); gl.uniform2fv(u.uFogP, fogP);
      gl.bindVertexArray(VAO.lin.v);
      gl.drawArrays(gl.LINES, 0, VAO.lin.n);
      // beams over triggered and winning setups
      if (VAO.beam.n) {
        u = pal(use(PR.beam));
        gl.uniformMatrix4fv(u.uVP, false, V.vp); gl.uniform1i(u.uData, 0); gl.uniform3fv(u.uEye, V.eye); gl.uniform1f(u.uTime, time); gl.uniform1f(u.uDim, dim);
        gl.uniform2fv(u.uFogP, fogP);
        gl.bindVertexArray(VAO.beam.v);
        gl.drawArrays(gl.TRIANGLES, 0, VAO.beam.n);
      }
      // traffic, dust, roof beacons
      u = pal(use(PR.pts));
      gl.uniformMatrix4fv(u.uVP, false, V.vp); gl.uniform1i(u.uData, 0); gl.uniform1f(u.uTime, reduced ? 0 : time);
      gl.uniform1f(u.uF, V.f * G.dpr); gl.uniform1f(u.uDim, dim); gl.uniform3fv(u.uEye, V.eye); gl.uniform2fv(u.uFogP, fogP);
      gl.bindVertexArray(VAO.pts.v);
      gl.drawArrays(gl.POINTS, 0, VAO.pts.n);
      gl.disable(gl.BLEND); gl.depthMask(true);
    }
    gl.bindVertexArray(null);

    // resolve, bloom, composite
    gl.disable(gl.DEPTH_TEST);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, FB.ms.f); gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, FB.scene.f);
    gl.blitFramebuffer(0, 0, W, H, 0, 0, W, H, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    gl.bindVertexArray(VAO.full);
    const pass = (pr, dst, src, set) => { gl.bindFramebuffer(gl.FRAMEBUFFER, dst ? dst.f : null); gl.viewport(0, 0, dst ? dst.w : G.cv.width, dst ? dst.h : G.cv.height); const uu = use(pr); gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, src.t); gl.uniform1i(uu.uTex, 0); set?.(uu); gl.drawArrays(gl.TRIANGLES, 0, 3); };
    pass(PR.pre, FB.a1, FB.scene, (uu) => { gl.uniform2f(uu.uTexel, 1 / W, 1 / H); gl.uniform1f(uu.uThr, HDR ? 0.55 : 0.42); });
    pass(PR.blur, FB.b1, FB.a1, (uu) => gl.uniform2f(uu.uDir, 1 / FB.a1.w, 0));
    pass(PR.blur, FB.a1, FB.b1, (uu) => gl.uniform2f(uu.uDir, 0, 1 / FB.a1.h));
    pass(PR.pre, FB.a2, FB.a1, (uu) => { gl.uniform2f(uu.uTexel, 1 / FB.a1.w, 1 / FB.a1.h); gl.uniform1f(uu.uThr, 0); });
    pass(PR.blur, FB.b2, FB.a2, (uu) => gl.uniform2f(uu.uDir, 1.6 / FB.a2.w, 0));
    pass(PR.blur, FB.a2, FB.b2, (uu) => gl.uniform2f(uu.uDir, 0, 1.6 / FB.a2.h));
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, G.cv.width, G.cv.height);
    u = use(PR.comp);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, FB.scene.t); gl.uniform1i(u.uScene, 0);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, FB.a1.t); gl.uniform1i(u.uB1, 1);
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, FB.a2.t); gl.uniform1i(u.uB2, 2);
    gl.uniform1f(u.uBloom, 0.9 * G.glow.v);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.activeTexture(gl.TEXTURE0);

    drawOverlay(st, now, fb);
    stepRoam(now);
  }

  /* ------------------------------------------------------------ the 2D overlay: wires, district names, ladder labels, tags */
  function drawOverlay(st, now, fb) {
    const c = G.oc, page = G.route.page;
    c.setTransform(G.dpr, 0, 0, G.dpr, 0, 0);
    c.clearRect(0, 0, G.w, G.h);
    // project every labelled building once
    for (const b of G.bld) {
      if (!b.ticker || (b.kind !== "pick" && b.kind !== "cand" && b.kind !== "index" && b !== G.hover && b.ticker !== st.focus)) { b.ok = false; continue; }
      const grow = clamp((now - b.born) / 900, 0, 1);
      if (!proj(b.x, b.h * easeOut(grow) + 0.12, b.z)) { b.ok = false; continue; }
      b.ok = grow > 0.3; b.sx = T.sx; b.sy = T.sy; b.f = clamp(1.25 - T.z / (V.dist * 1.7), 0.3, 1);
      b.ax = b.sx + 14; b.ay = b.sy - 12;
      if (proj(b.x, b.h * 0.62, b.z)) { b.wx = T.sx; b.wy = T.sy; } else { b.wx = b.sx; b.wy = b.sy; }
    }
    if (page === "command" && G.opts.anchors) drawWires(c, G.opts.anchors(), now);

    if (page === "command" || page === "jarvis") {
      c.font = "9px Michroma, Geist, sans-serif"; c.textAlign = "center"; c.textBaseline = "middle";
      c.lineJoin = "round";
      G.districts.forEach((w, i) => {
        if (!w.n || !proj(w.lx, 0.05, w.lz)) return;
        if (G.blocked.some((r) => T.sx > r.x - 30 && T.sx < r.x + r.w + 30 && T.sy > r.y - 8 && T.sy < r.y + (r.h || 26) + 8)) return;
        const hot = G.hoverWedge === i;
        c.lineWidth = 3.5; c.strokeStyle = "rgba(2,8,12,0.85)"; c.strokeText(w.sector, T.sx, T.sy);
        c.fillStyle = hot ? `rgba(${G.css.ice},1)` : `rgba(${CSS.text},0.66)`;
        c.fillText(w.sector, T.sx, T.sy);
        if (hot && page === "command") { c.font = "600 9.5px Geist, sans-serif"; c.fillStyle = `rgba(${CSS.amber},0.95)`; c.fillText("Click or scroll in to enter", T.sx, T.sy + 14); c.font = "9px Michroma, Geist, sans-serif"; }
      });
    }

    if (page === "ticker" && fb && G.ladder && CAM.xr.v > 0.3) {
      const L = G.ladder, a = clamp((CAM.xr.v - 0.3) / 0.7, 0, 1);
      const rows = [];
      for (const it of L.items) { const y = yOf(fb, L, it.v); if (proj(fb.x, y, fb.z)) rows.push({ ...it, sx: T.sx, sy: T.sy, s: T.s }); }
      if (L.last != null && proj(fb.x, G.elev.v, fb.z)) rows.push({ label: "Now", v: L.last, col: "ice", sx: T.sx, sy: T.sy, s: T.s, now: true });
      rows.sort((p, q) => p.sy - q.sy);
      for (let i = 1; i < rows.length; i++) rows[i].ly = Math.max(rows[i].sy, (rows[i - 1].ly ?? rows[i - 1].sy) + 17);
      if (rows.length) rows[0].ly = rows[0].sy;
      c.textBaseline = "middle"; c.textAlign = "left";
      for (const r of rows) {
        const x0 = r.sx + fb.rad * (r.ring ? 2.3 : 1.2) * r.s, x1 = Math.max(x0 + 18, r.sx + fb.rad * 2.4 * r.s + 22);
        const rgb = r.col === "text" ? CSS.text : CSS[r.col];
        c.strokeStyle = `rgba(${rgb},${(0.55 * a).toFixed(3)})`; c.lineWidth = 1;
        c.beginPath(); c.moveTo(x0, r.sy); c.lineTo(x1 - 6, r.ly); c.lineTo(x1, r.ly); c.stroke();
        c.font = "600 9px Michroma, Geist, sans-serif"; c.fillStyle = `rgba(${rgb},${((r.faint ? 0.6 : 1) * a).toFixed(3)})`;
        c.fillText(r.label.toUpperCase(), x1 + 6, r.ly);
        const lw = c.measureText(r.label.toUpperCase()).width;
        c.font = "500 11px 'JetBrains Mono', monospace"; c.fillStyle = `rgba(${r.now ? CSS.ice : CSS.text},${a.toFixed(3)})`;
        c.fillText(r.v >= 1000 ? r.v.toFixed(0) : r.v.toFixed(2), x1 + 12 + lw, r.ly);
      }
    }
    placeTags(st);
    for (const [t] of G.tags) {
      const b = G.byTicker.get(t);
      if (!b || !b.ok || b.tx == null) continue;
      c.strokeStyle = `rgba(${G.css.ice},${(0.45 * b.f).toFixed(3)})`; c.lineWidth = 1;
      c.beginPath(); c.moveTo(b.sx, b.sy); c.lineTo(b.ax, b.ay); c.lineTo(b.tx, b.ty); c.stroke();
    }
    drawFlight(c, now);
  }

  /* the flight between cities: speed streaks while climbing out, then the new city's name as it comes into view */
  function drawFlight(c, now) {
    const f = G.fly, A = G.area, cx = A.x + A.w / 2, cy = A.y + A.h / 2;
    if (f && !reduced) {
      const t = (now - f.t0) / 1000, k = f.swapped ? Math.max(0, 1 - (now - f.ts) / 900) : Math.min(1, t / 0.5);
      if (k > 0.01) {
        const R = Math.hypot(A.w, A.h) * 0.6, col = G.css.ice;
        c.lineCap = "round";
        for (let i = 0; i < 64; i++) {
          const a = hash("streak" + i) * TAU, sp = 0.6 + hash("sp" + i) * 0.9, ph = (t * sp * 1.6 + hash("ph" + i)) % 1;
          const r0 = R * (0.12 + ph * 0.9), r1 = r0 + R * (0.04 + 0.14 * ph);
          c.strokeStyle = `rgba(${col},${(k * 0.32 * Math.sin(ph * Math.PI)).toFixed(3)})`; c.lineWidth = 0.6 + ph * 1.4;
          c.beginPath(); c.moveTo(cx + Math.cos(a) * r0, cy + Math.sin(a) * r0); c.lineTo(cx + Math.cos(a) * r1, cy + Math.sin(a) * r1); c.stroke();
        }
        const gr = c.createRadialGradient(cx, cy, 0, cx, cy, R);
        gr.addColorStop(0, `rgba(${G.css.cyan},${(0.1 * k).toFixed(3)})`); gr.addColorStop(1, "rgba(0,0,0,0)");
        c.fillStyle = gr; c.fillRect(A.x, A.y, A.w, A.h);
      }
    }
    const cd = G.card;
    if (!cd || G.route.page !== "command") return;
    const t = (now - cd.t0) / 1000;
    if (t > 3.4) { G.card = null; return; }
    const a = Math.min(1, t / 0.45) * Math.min(1, Math.max(0, (3.4 - t) / 0.8)), y = cy - A.h * 0.18 + (1 - easeOut(Math.min(1, t / 0.6))) * 10;
    c.textAlign = "center"; c.textBaseline = "middle";
    c.font = "15px Michroma, Geist, sans-serif";
    c.lineWidth = 4; c.strokeStyle = `rgba(2,8,12,${(0.7 * a).toFixed(3)})`;
    const name = cd.name.toUpperCase().split("").join(String.fromCharCode(8202));
    c.strokeText(name, cx, y); c.fillStyle = `rgba(${G.css.ice},${a.toFixed(3)})`; c.fillText(name, cx, y);
    if (cd.sub) { c.font = "500 12px Geist, sans-serif"; c.strokeText(cd.sub, cx, y + 22); c.fillStyle = `rgba(${CSS.text},${(0.85 * a).toFixed(3)})`; c.fillText(cd.sub, cx, y + 22); }
  }

  function drawWires(c, list, now) {
    if (!list) return;
    for (const a of list) {
      const b = G.byTicker.get(a.t);
      if (!b || !b.ok) continue;
      const hot = a.hot || a.hover;
      const x0 = a.x, y0 = a.y, x1 = b.wx, y1 = b.wy;
      const k = Math.max(36, Math.abs(x1 - x0) * 0.5) * (x1 >= x0 ? 1 : -1);  // a list on the right wires leftward
      const c1x = x0 + k, c1y = y0, c2x = x1 - k * 0.45, c2y = y1;
      c.beginPath(); c.moveTo(x0, y0); c.bezierCurveTo(c1x, c1y, c2x, c2y, x1, y1);
      if (hot) {
        c.strokeStyle = `rgba(${G.css.cyan},${(0.22 * a.o).toFixed(3)})`; c.lineWidth = 4; c.stroke();
        c.strokeStyle = `rgba(${G.css.ice},${(0.9 * a.o).toFixed(3)})`; c.lineWidth = 1.2; c.stroke();
      } else { c.strokeStyle = `rgba(${G.css.cyan},${(0.24 * a.o).toFixed(3)})`; c.lineWidth = 1; c.stroke(); }
      c.fillStyle = `rgba(${hot ? G.css.ice : G.css.cyan},${(hot ? 1 : 0.6) * a.o})`;
      c.beginPath(); c.arc(x1, y1, hot ? 2.6 : 1.8, 0, TAU); c.fill();
      if (reduced) continue;
      const per = hot ? 1300 : 3200 + hash(a.t) * 1800;
      const t = ((now + hash(a.t + "w") * per) % per) / per, v = 1 - t;
      const px = v * v * v * x0 + 3 * v * v * t * c1x + 3 * v * t * t * c2x + t * t * t * x1;
      const py = v * v * v * y0 + 3 * v * v * t * c1y + 3 * v * t * t * c2y + t * t * t * y1;
      const s = hot ? 3 : 2, al = (hot ? 1 : 0.55) * a.o * Math.sin(Math.PI * t);
      const gr = c.createRadialGradient(px, py, 0, px, py, s * 3);
      gr.addColorStop(0, `rgba(${G.css.ice},${al})`); gr.addColorStop(1, `rgba(${G.css.cyan},0)`);
      c.fillStyle = gr; c.beginPath(); c.arc(px, py, s * 3, 0, TAU); c.fill();
    }
  }

  /* glass name tags */
  function wantedTags(st) {
    const page = G.route.page, want = new Set();
    if (page === "command") {
      if (st.focus) want.add(st.focus);
      // a strategy city is small: name its setups and its tallest candidates
      if (G.world !== "scan" && !G.fly) { let n = 0; for (const b of [...G.bld].sort((p, q) => (q.kind === "pick") - (p.kind === "pick") || q.h - p.h)) { if (n >= 7) break; if (b.ticker && (b.kind === "pick" || b.kind === "cand")) { want.add(b.ticker); n++; } } }
    }
    else if (page === "sector") { for (const b of G.bld) if (b.sector === G.route.sector && (b.kind === "pick" || b.kind === "cand" || (b.kind === "index" && G.route.sector === "INDEX"))) want.add(b.ticker); }
    else if (page === "jarvis") { (st.picks || []).slice(0, 6).forEach((p) => want.add(p.ticker)); }
    else if (page === "history" && st.tt) { (st.picks || []).forEach((p) => want.add(p.ticker)); }
    else if (page === "premarket") { (st.gappers || []).slice(0, 8).forEach((t) => want.add(t)); }
    if (G.hover && page !== "ticker" && !PASSIVE.has(page)) want.add(G.hover.ticker);
    return want;
  }
  function placeTags(st) {
    const want = wantedTags(st), items = [];
    const picks = st.tt ? new Map((st.picks || []).map((p) => [p.ticker, p])) : trackedMap(st, Object.keys(STRAT_WORLD).find((k) => STRAT_WORLD[k] === G.world));
    for (const t of want) {
      const b = G.byTicker.get(t);
      if (!b) continue;
      if (!b.ok) { if (b === G.hover && proj(b.x, b.h + 0.12, b.z)) { b.ok = true; b.sx = T.sx; b.sy = T.sy; b.f = 1; b.ax = b.sx + 14; b.ay = b.sy - 12; } else continue; }
      let el = G.tags.get(t);
      if (!el) {
        el = document.createElement("button"); el.type = "button"; el.dataset.dive = t; el.setAttribute("aria-label", `Open ${t}`);
        G.tagsEl.appendChild(el); G.tags.set(t, el);
      }
      const p = picks.get(t), isFocus = t === st.focus && G.route.page === "command";
      const bare = b.world && b.world !== "scan" && !p;
      const cert = b.certainty == null ? (b.kind === "low" || b.world !== "scan" && b.world ? "" : "—") : Math.round(b.certainty * 100) + "%";
      const key = `${t}|${b.dir}|${cert}|${p?.status}|${isFocus}|${b.kind}|${b.world}`;
      if (el._key !== key) {
        el._key = key;
        el.className = `ntag ${p ? p.status : b.kind === "low" ? "ghost low" : "ghost"}${isFocus ? " is-focus" : ""}`;
        const up = (b.dir ?? 1) > 0;
        el.innerHTML = b.kind === "low" || b.kind === "index" || bare ? `<b>${t}</b>${cert ? `<span class="c">${cert}</span>` : ""}` : `<span class="dir ${up ? "calls" : "puts"}"><svg aria-hidden="true"><use href="#${up ? "i-up" : "i-down"}"/></svg></span><b>${t}</b><span class="c">${cert}</span>`;
        el._w = el.offsetWidth || 70;
      }
      items.push({ t, b, el, p, isFocus, prio: (isFocus ? 10 : 0) + (b === G.hover ? 5 : 0) + (p ? 2 : 0) + b.f });
    }
    items.sort((x, y) => y.prio - x.prio);
    const A = G.area, placed = G.blocked.map((r) => ({ ...r }));
    const hitsAny = (x, y, w) => placed.some((r) => x < r.x + r.w + 4 && x + w + 4 > r.x && y < r.y + (r.h || 26) && y + 26 > r.y);
    const shown = new Set();
    for (const it of items) {
      const { b, el, isFocus, p } = it;
      const bx = clamp(b.ax + 3, A.x - 4, A.x + A.w - el._w + 4), by = b.ay - 12;
      const ymin = A.y + 2, ymax = A.y + A.h - 26;
      let x = bx, y = clamp(by, ymin, ymax), ok = !hitsAny(x, y, el._w);
      for (const dy of [-26, 26, -52, 52]) { if (ok) break; const yy = clamp(by + dy, ymin, ymax); if (!hitsAny(bx, yy, el._w)) { y = yy; ok = true; } }
      let op = 0.35 + 0.65 * b.f;
      if (isFocus || b === G.hover) op = Math.max(op, 0.95);
      if (!ok) op = Math.min(op, 0.2);
      placed.push({ x, y, w: el._w });
      b.tx = x; b.ty = y + 12;
      el.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
      el.style.opacity = op.toFixed(2);
      el.style.zIndex = String(Math.round(b.f * 50) + (isFocus ? 100 : 0) + (p ? 50 : 0));
      shown.add(it.t);
    }
    for (const [t, el] of G.tags) if (!shown.has(t)) { el.remove(); G.tags.delete(t); const b = G.byTicker.get(t); if (b) b.tx = null; }
  }

  /* ------------------------------------------------------------ picking */
  function hitBuilding(px, py) {
    const r = ray(px, py);
    let best = null, bt = Infinity;
    for (const b of G.bld) {
      if (!b.ticker || b.kind === "tree") continue;
      const rad = Math.max(b.rad || b.fs, 0.12) * (b.kind === "low" ? 1 : 1.05);
      const mn = [b.x - rad, 0, b.z - rad], mx = [b.x + rad, b.h, b.z + rad];
      let t0 = 0, t1 = Infinity, hit = true;
      for (let k = 0; k < 3; k++) {
        const o = r.o[k], d = r.d[k];
        if (Math.abs(d) < 1e-8) { if (o < mn[k] || o > mx[k]) { hit = false; break; } continue; }
        let ta = (mn[k] - o) / d, tb = (mx[k] - o) / d;
        if (ta > tb) [ta, tb] = [tb, ta];
        t0 = Math.max(t0, ta); t1 = Math.min(t1, tb);
        if (t0 > t1) { hit = false; break; }
      }
      if (hit && t0 < bt) { bt = t0; best = b; }
    }
    return best;
  }
  function wedgeIndexAt(px, py) {
    const g = groundAt(px, py);
    if (!g) return -2;
    const s = districtAt(g[0], g[2]);
    if (s === "INDEX") return -1;
    return s ? G.districts.findIndex((w) => w.sector === s) : -2;
  }
  function showTip(b, x, y) {
    const tip = G.tipEl;
    if (!b) { tip.hidden = true; return; }
    tip.innerHTML = G.opts.tipHtml(b);
    tip.hidden = false;
    tip.style.left = clamp(x + 16, 8, G.w - 220) + "px";
    tip.style.top = clamp(y - 14, 8, G.h - 90) + "px";
  }

  /* ------------------------------------------------------------ free roaming */
  const clampTarget = () => {
    const r = Math.hypot(CAM.tx.t, CAM.tz.t), lim = 26;
    if (r > lim) { CAM.tx.set((CAM.tx.t / r) * lim); CAM.tz.set((CAM.tz.t / r) * lim); }
  };
  function zoomRange() {
    const p = G.route.page;
    if (p === "sector") return [0.08, 0.95];
    if (p === "ticker") return [0.05, 1.2];
    return [0.12, 2.0];
  }
  function stepKeys(dt) {
    if (!G.keys.size || PASSIVE.has(G.route.page)) return;
    const k = G.keys, fast = k.has("shift") ? 2.2 : 1;
    let f = 0, s = 0, rot = 0, z = 0;
    if (k.has("w")) f += 1; if (k.has("s")) f -= 1; if (k.has("d")) s += 1; if (k.has("a")) s -= 1;
    if (k.has("q") || k.has("arrowleft")) rot += 1; if (k.has("e") || k.has("arrowright")) rot -= 1;
    if (k.has("=") || k.has("+") || k.has("r")) z -= 1; if (k.has("-") || k.has("f")) z += 1;
    const yaw = CAM.yaw.t, sp = V.dist * 0.75 * fast * dt;
    if (f || s) {
      G.userMoved = true;
      CAM.tx.set(CAM.tx.t + (-Math.sin(yaw) * f + Math.cos(yaw) * s) * sp);
      CAM.tz.set(CAM.tz.t + (-Math.cos(yaw) * f - Math.sin(yaw) * s) * sp);
      clampTarget();
    }
    if (rot) CAM.yaw.set(CAM.yaw.t + rot * 1.5 * fast * dt);
    if (z) { const [lo, hi] = zoomRange(); CAM.zoom.set(clamp(CAM.zoom.t * Math.exp(z * 1.6 * dt), lo, hi)); }
    G.lastInteract = performance.now();
  }
  /* roaming over another district while inside one switches the side panel to it */
  function stepRoam(now) {
    if (G.route.page !== "sector" || !G.userMoved) return;
    const s = districtAt(CAM.tx.v, CAM.tz.v);
    if (!s || s === G.route.sector) { G.roam.sec = null; return; }
    if (G.roam.sec !== s) { G.roam.sec = s; G.roam.since = now; return; }
    if (now - G.roam.since > 380 && G.opts.onRoam) { G.roam.sec = null; G.route = { page: "sector", sector: s }; G.opts.onRoam(s); G.blocked = G.opts.blocked ? G.opts.blocked(G.route) : []; }
  }

  function bindPointer() {
    const cv = G.cv;
    cv.addEventListener("contextmenu", (e) => e.preventDefault());
    cv.addEventListener("pointerdown", (ev) => {
      const pan = ev.button === 2 || ev.button === 1 || ev.shiftKey;
      G.drag = { x: ev.clientX, y: ev.clientY, moved: 0, pan, g: pan ? groundAt(ev.clientX, ev.clientY, CAM.ty.t) : null };
      cv.setPointerCapture(ev.pointerId);
    });
    cv.addEventListener("pointermove", (ev) => {
      const x = ev.clientX, y = ev.clientY, page = G.route.page;
      if (G.drag) {
        const dx = x - G.drag.x, dy = y - G.drag.y;
        G.drag.moved += Math.abs(dx) + Math.abs(dy);
        if (G.drag.moved > 4 && page !== "wire") {
          cv.classList.add("dragging");
          if (G.drag.pan && G.drag.g) {
            const g2 = groundAt(x, y, CAM.ty.t);
            if (g2) { G.userMoved = true; CAM.tx.set(CAM.tx.t + (G.drag.g[0] - g2[0])); CAM.tz.set(CAM.tz.t + (G.drag.g[2] - g2[2])); CAM.tx.snap(CAM.tx.t); CAM.tz.snap(CAM.tz.t); clampTarget(); }
          } else {
            CAM.yaw.set(CAM.yaw.t - dx * 0.006);
            CAM.el.set(clamp(CAM.el.t + dy * 0.004, 0.06, 1.42));
          }
          G.hover = null; G.tipEl.hidden = true;
        }
        G.drag.x = x; G.drag.y = y;
        G.lastInteract = performance.now();
        return;
      }
      const b = PASSIVE.has(page) ? null : hitBuilding(x, y);
      G.hover = b;
      G.hoverWedge = !b && G.world === "scan" && (page === "command" || page === "sector") ? wedgeIndexAt(x, y) : -2;
      if (page === "sector" && G.hoverWedge >= 0 && G.districts[G.hoverWedge].sector === G.route.sector) G.hoverWedge = -2;
      cv.style.cursor = b || G.hoverWedge > -2 ? "pointer" : "";
      showTip(b, x, y);
    });
    const end = (ev) => {
      if (!G.drag) return;
      const click = G.drag.moved <= 4, wasPan = G.drag.pan;
      cv.classList.remove("dragging");
      G.drag = null;
      G.lastInteract = performance.now();
      if (!click || wasPan) return;
      const page = G.route.page;
      if (PASSIVE.has(page)) return;
      const b = hitBuilding(ev.clientX, ev.clientY);
      if (b) { G.opts.onNeuron(b.ticker); return; }
      if (G.world === "scan" && (page === "command" || page === "sector")) {
        const wi = wedgeIndexAt(ev.clientX, ev.clientY);
        const sec = wi === -1 ? "INDEX" : wi >= 0 ? G.districts[wi].sector : null;
        if (sec && !(page === "sector" && sec === G.route.sector)) G.opts.onRegion(sec);
      }
    };
    cv.addEventListener("pointerup", end);
    cv.addEventListener("pointercancel", end);
    cv.addEventListener("pointerleave", () => { if (!G.drag) { G.hover = null; G.hoverWedge = -2; G.tipEl.hidden = true; } });
    cv.addEventListener("dblclick", (ev) => {
      if (PASSIVE.has(G.route.page) || G.route.page === "ticker") return;
      const g = groundAt(ev.clientX, ev.clientY);
      if (!g) return;
      CAM.tx.set(g[0]); CAM.tz.set(g[2]); clampTarget(); G.userMoved = true;
      const [lo] = zoomRange(); CAM.zoom.set(Math.max(lo, CAM.zoom.t * 0.6));
      G.lastInteract = performance.now();
    });
    cv.addEventListener("wheel", (ev) => {
      const page = G.route.page;
      if (PASSIVE.has(page)) return;
      ev.preventDefault();
      const now = performance.now();
      G.lastInteract = now;
      if (now < G.wheelLock) return;
      const dy = ev.deltaMode === 1 ? ev.deltaY * 18 : ev.deltaY;
      const k = clamp(Math.exp(dy * 0.0026), 0.72, 1.38);
      const [lo, hi] = zoomRange();
      const z0 = CAM.zoom.t, z1 = clamp(z0 * k, lo, hi), kk = z1 / z0;
      // zoom toward whatever is under the cursor
      const g = groundAt(ev.clientX, ev.clientY, CAM.ty.t);
      if (g && page !== "ticker") { G.userMoved = true; CAM.tx.set(g[0] + (CAM.tx.t - g[0]) * kk); CAM.tz.set(g[2] + (CAM.tz.t - g[2]) * kk); clampTarget(); }
      CAM.zoom.set(z1);
      if (page === "command" && G.world === "scan" && dy < 0 && z0 <= 0.42) {
        const wi = wedgeIndexAt(ev.clientX, ev.clientY);
        const sec = districtAt(CAM.tx.t, CAM.tz.t) || (wi === -1 ? "INDEX" : wi >= 0 ? G.districts[wi].sector : null);
        if (sec) { G.wheelLock = now + 700; G.keepCam = true; G.opts.onRegion(sec); }
      } else if (page === "sector" && dy > 0 && z0 >= hi * 0.98) {
        G.wheelLock = now + 700; G.keepCam = true; G.opts.onBack();
      } else if (page === "ticker" && dy > 0 && z0 >= hi * 0.98) {
        G.wheelLock = now + 700; G.opts.onBack();
      }
    }, { passive: false });

    const keyName = (e) => (e.key.length === 1 ? e.key.toLowerCase() : e.key.toLowerCase());
    const MOVE = new Set(["w", "a", "s", "d", "q", "e", "r", "f", "=", "+", "-", "arrowleft", "arrowright", "shift"]);
    addEventListener("keydown", (e) => {
      const typing = /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName) || document.activeElement?.isContentEditable;
      if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
      const k = keyName(e);
      if (!MOVE.has(k)) return;
      G.keys.add(k);
      if (k !== "shift") e.preventDefault();
    });
    addEventListener("keyup", (e) => { G.keys.delete(keyName(e)); if (e.key === "Shift") G.keys.delete("shift"); });
    addEventListener("blur", () => G.keys.clear());
  }

  /* ------------------------------------------------------------ public */
  const KIND = { triggered: 1, win: 2, loss: 3 };
  function event(ticker, status) {
    if (!KIND[status]) return;
    G.shocks.push({ ticker, kind: KIND[status], born: performance.now() });
    if (G.shocks.length > 12) G.shocks.shift();
  }
  function mood(m) { G.mood = m; }
  function weather(kind) { G.sky = kind; if (G.world === "scan") FOG_T.set(SKY[kind] || SKY.calm); }
  function measure() { G.area = G.opts.areaFor(G.route); G.blocked = G.opts.blocked ? G.opts.blocked(G.route) : []; }
  function look(ticker) {
    if (G.route.page !== "command") return;
    const b = G.byTicker.get(ticker);
    if (!b) { const w = G.fly ? null : worldFor(ticker, G.opts.getState()); if (w && w !== G.world) fly(w); return; }
    CAM.yaw.set(nearestAngle(Math.atan2(b.x, b.z), CAM.yaw.v));
    G.lastInteract = performance.now() + 4000;
  }

  function layout() {
    const raw = devicePixelRatio || 1;
    G.w = innerWidth; G.h = innerHeight;
    G.dpr = Math.min(raw, G.w * G.h * raw * raw > 5.2e6 ? 1.5 : 2);
    G.cv.width = Math.round(G.w * G.dpr); G.cv.height = Math.round(G.h * G.dpr);
    G.ov.width = G.cv.width; G.ov.height = G.cv.height;
    if (G.ok) buildTargets(G.cv.width, G.cv.height);
    for (const el of G.tags.values()) el._key = null;
    view(G.route);
  }

  let last = 0;
  function frame(t) {
    const dt = Math.min(0.25, last ? (t - last) / 1000 : 0.016);
    last = t;
    stepParallax(dt);
    if (G.ok && !gl.isContextLost()) draw(t, dt);
    G.opts.onFrame?.(t, dt, P);
    requestAnimationFrame(frame);
  }

  function init(opts) {
    G.opts = opts;
    G.cv = document.getElementById("brain");
    G.ov = document.createElement("canvas"); G.ov.id = "overlay"; G.ov.setAttribute("aria-hidden", "true");
    G.cv.after(G.ov); G.oc = G.ov.getContext("2d");
    G.tagsEl = document.getElementById("tags");
    G.tipEl = document.getElementById("radar-tip");
    G.ok = initGL();
    if (!G.ok) console.warn("WebGL2 is not available; the city view is off.");
    addEventListener("resize", layout);
    layout();
    CAM.cx.snap(CAM.cx.t); CAM.cy.snap(CAM.cy.t); CAM.rp.snap(CAM.rp.t);
    bindPointer();
    if (G.ok) { buildCity(opts.getState()); G.syncKey = ""; }
    requestAnimationFrame(frame);
  }

  window.World = {
    init, sync, view, event, mood, weather, measure, look, P, fly,
    worlds: Object.fromEntries(Object.entries(WORLDS).map(([k, w]) => [k, { name: w.name, short: w.short, color: rgbStr(w.cy) }])),
    get world() { return G.world; },
    get flying() { return !!G.fly; },
    get cam() { return Object.fromEntries(Object.entries(CAM).map(([k, v]) => [k, +v.v.toFixed(3)])); },
    relayout: layout,
    get busy() { return CAM.zoom.busy || CAM.cx.busy || CAM.tx.busy; },
  };
})();

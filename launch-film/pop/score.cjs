const fs=require('fs'),R=48000,N=30*R,out=[new Float32Array(N),new Float32Array(N)],tau=2*Math.PI,{sin,exp}=Math
let seed=45;function rand(){seed=seed*16807%2147483647;return seed/1073741824-.5}
function hit(t,d,v,fn,pan=0){
 for(let j=0,i=Math.round(t*R);j<d*R&&i<N;j++,i++){
 let x=j/R,y=v*fn(x,x/d)*Math.min(1,x*460,(d-x)*80)
 out[0][i]+=y*(1-pan);out[1][i]+=y*(1+pan)}}
function key(t,n,d,v,pan=0,mode=0){
 let f=tau*440*2**((n-69)/12)
 hit(t,d,v,(x,u)=>{
 let a=x*f
 if(mode===1)return Math.tanh(1.6*sin(a)+.4*sin(a*2))*exp(-1.4*u)
 if(mode===2)return (sin(a)+sin(a*1.004)+.3*sin(a*2))*.45*exp(-3*u)
 return (sin(a+1.2*exp(-20*x)*sin(2*a))+.17*sin(3*a)+.09*sin(5*a))*exp(-3*u)
 },pan)}
function pop(t,n,d=.16,v=.135){key(t,n,d,v);key(t+.19,n,d,.24*v,.56);key(t+.38,n,d,.18*v,-.6)}
let chords=[[38,54,57,61,64],[42,57,61,64,68],[35,54,57,62,66],[40,56,59,62,66],[33,56,59,61,64]]
for(let bar=0;bar<15;bar++){
 let t=bar*2,[root,...notes]=chords[[0,1,2,3,0,1,2,3,0,1,2,3,0,3,4][bar]]
 for(let [a,v] of [[0,1],[.75,.6],[1.25,.8],[1.75,.5]])notes.forEach((n,i)=>key(t+a+.009*i,n,bar===14?1.1:.46,.068*v,(i-1.5)*.37,2))
 if(bar===14){key(t,root,1.6,.24,0,1);break}
 for(let j=0;j<16;j++){
 let time=t+j*.125
 if(time>20.46&&time<21.35||time>26.9)continue
 if([0,3,6,8,11,14].includes(j))key(time,root+(j===3||j===11?12:0),j%8?.205:.35,.19,0,1)
 if([0,6,8,14].includes(j))hit(time,.32,.39,x=>sin(tau*(51*x+2.1*(1-exp(-44*x))))*exp(-12*x))
 if(j%8===4)hit(time,.2,.28,x=>(rand()+.36*sin(1210*x))*exp(-19*x))
 if(j%2===0||j===15){let last=0;hit(time,.08,j%4?.116:.065,x=>{let n=rand(),s=n-last;last=n;return s*exp(-55*x)},.4*sin(j))}
 if([1,4,7,10,12,15].includes(j)&&bar%3!==1)key(time,notes[(j+bar)%4]+12,.2,.076,.35*sin(j))
 }}
for(let t of [2.53,5.53,8.53,11.53,15.53,19.53,23.03,26.53]){
 let low=0;hit(t,.48,.29,(x,u)=>{low+=(rand()-low)*(.02+.5*u*u);return low*sin(u*Math.PI)})
}
for(let i=0;i<24;i++)hit(3.27+i*.066,.04,.14,x=>(rand()+.45*sin(2800*x))*exp(-106*x))
for(let t of [.45,1.8,5.34,7.04,14.59,18.99,21.17,25.44,27.43]){
 hit(t,.095,.2,x=>sin(tau*(1030*x-4450*x*x))*exp(-38*x))}
for(let [t,n] of [[0,74],[.25,76],[.5,81],[.875,78],[1.5,76],[2,73],[6,71],[6.125,74],[6.25,78],[6.375,81],[7,83],[7.25,80],[9,73],[9.375,76],[10,81],[10.75,80],[11,76],[12,71],[12.25,74],[14.6,76],[14.72,80],[14.84,83],[16,78],[16.5,74],[17,81],[20,78],[20.25,81],[21.2,83],[21.32,86],[21.46,90],[22,88],[22.5,83],[23.5,80],[24,78],[25.5,74],[25.625,78],[25.75,81],[26,86],[27,83],[27.25,80],[27.5,76],[28,81],[28.375,88],[28.75,93]])pop(t,n,t>27?.92:.43)
const buf=Buffer.alloc(N*8)
for(let i=0;i<N;i++)for(let j=0;j<2;j++)buf.writeFloatLE(.89*Math.tanh(1.47*out[j][i])*Math.min(1,(N-i)/34000),i*8+j*4)
require('child_process').execFileSync('ffmpeg',['-v','error','-y','-f','f32le','-ar','48000','-ac','2','-i','-','score.wav'],{input:buf})

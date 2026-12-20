const {sin,cos,exp,tanh,PI}=Math, rate=48000,N=30*rate,beat=.375,tau=2*PI
const channels=[new Float64Array(N),new Float64Array(N)]
let seed=157
function noise(){seed=seed*16807%2147483647;return seed/1073741824-1}
function play(t,d,v,fn,pan=0,attack=.001,release=.014){
 for(let j=0,i=Math.round(t*rate);i<N&&j<d*rate;i++,j++){
 let x=j/rate,s=v*fn(x,x/d)*Math.min(1,x/attack,(d-x)/release)
 channels[0][i]+=s*(1-pan);channels[1][i]+=s*(1+pan)
 }}
const hz=n=>tau*440*2**((n-69)/12)
function kick(t){
 play(t,.33,.68,x=>sin(tau*(54*x+2.4*(1-exp(-43*x))))*exp(-10*x)+.16*noise()*exp(-510*x))
}
function clap(t,v=1){
 play(t,.19,.24*v,x=>sin(tau*(186*x+.6*(1-exp(-84*x))))*exp(-25*x))
 for(let i=0;i<4;i++){
 let filt=0
 play(t+i*.009,i===3?.24:.026,v*(i===3?.29:.21),x=>{
 let n=noise();filt+=.46*(n-filt);return (n-filt)*exp(-(i===3?17:68)*x)},(i-1.5)*.28)
 }}
function hat(t,d,v,pan){
 let old=0
 play(t,d,v,(x,u)=>{let n=noise(),h=n-old;old=n;return h*exp(-4*u)},pan,.0005,.005)
}
function bass(t,n,d){
 let f=hz(n)
 play(t,d,.34,(x,u)=>tanh(1.28*sin(f*x)+.6*sin(2*f*x)+.32*sin(3*f*x)+.22*sin(4*f*x)*exp(-24*x))*(1-.34*u),0,.004,.024)
}
function stabs(t,notes,d,v){
 notes.forEach((n,i)=>{
 let f=hz(n)
 play(t+i*.003,d,.069*v,(x,u)=>{
 let a=x*f
 return (sin(a)+.46*sin(a*1.006)+.35*sin(2*a)+.26*sin(3*a)+.16*sin(4*a)*exp(-14*x))*exp(-2*u)
 },(i-1.5)*.38,.006,.032)
 })}
function lead(t,n,d,v=1){
 for(let k=0;k<3;k++){
 let f=hz(n)
 play(t+k*beat*.75,d,v*[.163,.045,.022][k],(x,u)=>{
 let a=f*x+.085*sin(34*x)-.36*exp(-94*x)
 return (tanh(1.55*sin(a)+.44*sin(2*a)+.26*sin(3*a))+.36*sin(a*1.004)+.24*sin(2*a)*exp(-8*x))*(1-.5*u)
 },[0,.57,-.57][k],.005,.029)
 }}
// D major, two-bar call and response
const harmony=[[31,55,59,62,69],[33,57,61,64,71],[35,54,59,62,69],[38,54,57,62,64]]
const hooks=[
 [[0,74,3],[3,78,2],[6,81,3],[10,83,2],[12,81,3]],
 [[0,76,3],[4,73,2],[6,76,3],[10,81,5]],
 [[0,74,3],[3,78,2],[6,81,3],[10,83,2],[12,86,3]],
 [[0,81,4],[5,78,3],[8,76,2],[10,74,5]]]
for(let b=0;b<20;b++){
 let t=b*1.5,part=b%4,[root,...notes]=harmony[part],breakdown=b===13, build=b===12||b===17
 if(b===19){kick(t);bass(t,38,1.02);stabs(t,notes,1.45,1.55);lead(t,74,1.03);lead(t,86,.67,.56);hat(t,.88,.101,.24);break}
 for(let j=0;j<16;j++){
 let a=t+j*beat/4+(j%2?.009:0)
 if(breakdown&&j>=5)continue
 if(j%4===0&&!(build&&j>=12))kick(a)
 if(j%8===4)clap(a)
 if(build&&j>=9&&j!==12)clap(a,.19+.035*(j-9))
 if(j%4===2)hat(a,.17,.104,.25)
 else if(j%2===1)hat(a,.05,.043,-.52)
 if([0,2,5,7,10,12,14].includes(j))bass(a,root+([5,12].includes(j)?12:j===7?7:0),j===2||j===7?.23:.149)
 if([2,6,9,14].includes(j))stabs(a,notes,j===9?.29:.159,1.1)
 if(b>=4&&j%2===1&&b%4===3)lead(a,notes[(j>>1)%4]+12,.087,.28)
 }
 if(b===13)continue
 if([2,3,8,9,12].includes(b)){
 for(let j of [0,3,6,10,12])lead(t+j*beat/4,notes[(j+b)%4]+12,.132,.61)
 }else for(let [j,n,len] of hooks[part])lead(t+j*beat/4,n,len*beat/4)
 if([0,4,8,14,18].includes(b))hat(t,.77,.088,-.24)
}
for(let t of [3,6,9,12,16,20,21.4,23.5,27]){
 let low=0;play(t-.51,.56,.17,(x,u)=>{low+=(noise()-low)*(.03+.38*u*u);return low*sin(PI*u)**.7})
}
for(let i=0;i<24;i++)play(3.27+i*.066,.04,.115,x=>(noise()+.47*sin(2750*x))*exp(-98*x))
for(let t of [.45,1.8,5.34,7.04,14.59,18.99,21.17,25.44,27.43])play(t,.097,.215,x=>sin(tau*(950*x-4010*x*x))*exp(-34*x))
for(let [t,n] of [[20.4,81],[20.59,78],[20.78,74],[21.17,83],[21.26,86],[21.35,90],[25.52,86],[25.63,90],[25.74,93]])lead(t,n,.23,.71)
// Short stereo room and soft limiting
let buf=Buffer.alloc(N*8)
for(let i=0;i<N;i++)for(let j=0;j<2;j++){
 let c=channels[j]
 for(let delay of [1541+j*113,2417-j*89,3671+j*59])if(i>=delay)c[i]+=.095*c[i-delay]
 buf.writeFloatLE(.56*tanh(1.45*c[i])*Math.min(1,(N-i)/24000),8*i+4*j)
}
const ff=(args,input)=>require('child_process').execFileSync('ffmpeg',['-v','error','-y',...args],{input})
ff(['-f','f32le','-ar','48000','-ac','2','-i','-','Upbeat.wav'],buf)
ff(['-i','Zuse-Code-Pop.mp4','-i','Upbeat.wav','-map','0:v','-map','1:a','-c:v','copy','-c:a','aac','-b:a','256k','-movflags','+faststart','Zuse-Code-Upbeat.mp4'])


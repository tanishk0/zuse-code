const fs=require('fs'),R=48000,N=R*32,{sin,cos,exp,PI,tanh}=Math,q=PI*2,L=new Float64Array(N),D=new Float64Array(N)
let seed=197;function rand(){seed=seed*16807%2147483647;return seed/1073741824-1}
function sound(t,d,v,fn,p=0,a=.001){
 for(let i=Math.round(t*R),j=0;i<N&&j<d*R;i++,j++){
 let x=j/R,s=v*fn(x,x/d)*Math.min(1,x/a,(d-x)*130)
 L[i]+=s*(1-p);D[i]+=s*(1+p)
 }}
function drum(t,f,v,p=0){
 let lo=0
 sound(t,.61,v,x=>{
 lo+=.28*(rand()-lo)
 let w=q*f*(x+.011*(1-exp(-67*x)))
 return .72*sin(w)*exp(-8.9*x)+.42*sin(w*1.53)*exp(-14*x)+.23*sin(w*2.04)*exp(-22*x)+1.1*lo*exp(-56*x)+.08*rand()*exp(-12*x)
 },p)
}
function wood(t,f,v,p){
 let w=q*f
 sound(t,.19,v,x=>sin(w*x)*exp(-38*x)+.47*sin(w*1.78*x)*exp(-66*x)+rand()*exp(-186*x),p)
}
function bar(t,n,v,d=.78,p=0){
 let f=440*2**((n-69)/12)*q
 sound(t,d,v,(x,u)=>sin(f*x)*exp(-4.8*u)+.35*sin(f*3.98*x)*exp(-17*u)+.22*sin(f*5.86*x)*exp(-36*u)+.42*rand()*exp(-401*x),p,.002)
}
function brush(t,v,p,d=.139){
 let prev=0
 sound(t,d,v,(x,u)=>{let n=rand(),y=n-prev;prev=n;return y*exp(-4*u)},p,.016)
}
function swell(t,d,v){
 let s=0
 sound(t,d,v,(x,u)=>{s+=(rand()-s)*(.035+.31*u);return s*sin(PI*u)**2},-.23,.035)}
// Muted pizzicato and tuned percussion. Two accents per phrase.
for(let i=0;i<16;i++){
 let t=2*i,root=[38,43,35,40,38,43,35,40,38,43,35,40,38,43,33,38][i]
 let soft=[2,5,8,10,13].includes(i)
 if(!soft){
 drum(t,68,.55);drum(t+.5,76,.4,.09)
 if(i<15){bar(t,root,.22,1.25);bar(t+.5,root+12,.12,.52)}
 }else{
 drum(t,94,.2,-.2);bar(t,root,.19,1.2)
 }
 if(i===15)break
 for(let j=0;j<8;j++)brush(t+j*.25+(j%2?.017:0),(.017+.014*(j%2)+.007*rand())*(soft?.53:1),.4*sin(i+j),.19)
 if(i%3!==2){
 wood(t+1.007,472,.065,-.44);wood(t+1.157,350,.055,.34)
 drum(t+1.75,124,.13,-.35)
 }else{
 for(let j=0;j<4;j++)wood(t+1.5+j*.115,320+73*j,.028+j*.009,.45-j*.23)
 }
 if(i>=1){
 let notes=[[66,69,76,74],[71,69,62,66],[74,69,66,62],[67,71,76,78]][i%4]
 let rhythm=i%2?[.73,1.25,1.51,1.756]:[.25,.875,1.375,1.63]
 rhythm.forEach((a,j)=>bar(t+a,notes[j]-(j===1||i%3===0?12:0),[.108,.099,.078,.069][j],.65,.32*cos(j+i)))
 }
 if(i>=2&&i<=14){
 let f=440*2**((root+12-69)/12)*q
 sound(t+.05,1.85,.068,(x,u)=>(sin(f*x)+.48*sin(f*1.004*x)+.32*sin(1.5*f*x))*sin(PI*u)**2,.2,.05)
 }
}
for(let t of [2,4,8,10,14,16.5,19.5,21,22,24.5,27.5,28,30])swell(t-.38,.47,.078)
if(!process.argv.includes("--music")) for(let t of [7.5,10.5,13.5,19.5,24,27.5]){
 wood(t,930,.14,0);wood(t+.046,631,.081,.1);brush(t,.09,.07,.064)
}
if(!process.argv.includes("--music")) for(let j=0;j<32;j++){let t=4.87+j*.0525;wood(t,410+rand()*140,.028+rand()*.011,rand()*.29);brush(t,.041,.3,.05)}
for(let t of [3.5,11.5,16.5,21,25,29,30.5]){
 bar(t,81,.066,1.32,-.24);bar(t+.117,86,.052,1.24,.24)
}
for(let t of [1.5,7,13,19,27,29.5])for(let j=0;j<6;j++)drum(t+j*.081,155-j*13,.024+j*.009,.4-.14*j)
bar(30,50,.27,1.75);bar(30.5,66,.17,1.45);bar(30.75,69,.12,1.24)
const buf=Buffer.alloc(N*8)
for(let i=0;i<N;i++)for(let j=0;j<2;j++){
 let c=j?D:L
 for(let delay of [1221+j*151,1742-j*79,2349+j*221,3391-j*110,4601+j*221,6381-j*160])if(i>=delay)c[i]+=.143*c[i-delay]
 buf.writeFloatLE(.82*tanh(2.35*c[i])*Math.min(1,(N-i)/33000),8*i+j*4)
}
require('child_process').execFileSync('ffmpeg',['-v','error','-y','-f','f32le','-ar','48000','-ac','2','-i','-',...(process.argv.includes('--music')?['-b:a','320k','Zuse-Code-Studio.mp3']:['score.wav'])],{input:buf})



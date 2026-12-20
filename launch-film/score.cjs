const rate=48000,N=rate*32,L=new Float32Array(N),R=new Float32Array(N),sin=Math.sin,pi=Math.PI*2;
let seed=18;function noise(){seed=seed*16807%2147483647;return seed/1073741824-1}
function sound(start,len,v,pan,f){
 for(let i=0,j=Math.round(start*rate);i<len*rate&&j+i<N;i++){
 let t=i/rate,s=v*f(t)*Math.min(1,(len-t)*100,t*1500);
 L[j+i]+=s*(1-pan);R[j+i]+=s*(1+pan)
 }}
function note(t,n,v,d,p=0,pad=false){
 let w=pi*440*2**((n-69)/12)
 sound(t,d,v,p,x=>pad?Math.min(x*4,1,(d-x)*1.8)*(.57*sin(w*x)+.43*sin(w*1.003*x)):
 Math.exp(-4*x/d)*(sin(w*x+.55*Math.exp(-12*x)*sin(w*x*2))+.15*sin(w*x*2.003)))}
function bell(t,n,v=.12){
 note(t,n,v,1.8);note(t+.375,n,v*.27,1.7,-.55);note(t+.75,n,v*.14,1.6,.6)}
function air(t,d,v){let a=0;sound(t,d,v,0,x=>(a=.93*a+.07*noise())*sin(Math.PI*x/d)**3)}
const chords=[[38,57,61,64,66],[33,56,59,61,64],[40,56,59,62,66],[35,54,57,61,64]]
for(let b=0;b<16;b++){
 const t=b*2,[bass,...ch]=chords[b===15?1:b%4];
 ch.forEach((n,i)=>note(t+.035*i,n,b<2?.028:.048,2.55,(i-1.5)*.35,true))
 note(t,bass,b<2?.085:.18,2.2)
 if(b<2||b>=14)continue
 for(let i=0;i<8;i++){
 let a=t+i*.25;if(a>25.1&&a<26||a>27.45)continue
 if([0,3,4].includes(i))sound(a,.39,.32,0,x=>sin(pi*(50*x+1.8*(1-Math.exp(-43*x))))*Math.exp(-11*x))
 if(i%4===2)sound(a,.18,.095,0,x=>(noise()+.5*sin(1190*x))*Math.exp(-24*x))
 if(i%2){let q=0;sound(a,.085,.048,.34,x=>{let n=noise(),h=n-q;q=n;return h*Math.exp(-63*x)})}
 if([0,2,3,5,7].includes(i))note(a,ch[[0,1,2,3,2,1,0,2][i]]+12,i%2?.047:.072,.58,.42*sin(i))
 }}
for(let [t,n] of [[0,76],[1.16,69],[1.29,68],[4,81],[4.5,78],[5.25,76],[11.43,76],[12,81],[13.75,69],[14.63,73],[15.5,76],[16.38,81],[18,78],[19.1,81],[24.5,76],[24.75,81],[26,85],[26.5,83],[28,81],[28.5,76],[29,73],[30,81]])bell(t,n)
for(let i=0;i<38;i++)sound(8.44+i*.059,.05,.062,.25*noise(),x=>(noise()+sin(3150*x))*Math.exp(-94*x))
for(let t of [3.37,7.45,11.5,17.42,21.5,25.35,27.4])air(t,.87,.29)
let buf=Buffer.alloc(44+N*4)
buf.write('RIFF');buf.writeUInt32LE(buf.length-8,4);buf.write('WAVEfmt ',8);buf.writeUInt32LE(16,16);buf.writeUInt16LE(1,20);buf.writeUInt16LE(2,22);buf.writeUInt32LE(rate,24);buf.writeUInt32LE(rate*4,28);buf.writeUInt16LE(4,32);buf.writeUInt16LE(16,34);buf.write('data',36);buf.writeUInt32LE(N*4,40)
for(let i=0;i<N;i++){let gain=30000*Math.min(1,(N-i)/64000);buf.writeInt16LE(Math.tanh(L[i]*1.55)*gain,44+i*4);buf.writeInt16LE(Math.tanh(R[i]*1.55)*gain,46+i*4)}
require('fs').writeFileSync('score.wav',buf)

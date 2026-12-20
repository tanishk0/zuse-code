const canvas=document.createElement('canvas'),c=canvas.getContext('2d',{alpha:false});
canvas.width=1920;canvas.height=1080;
const ink='#101114',paper='#efefeb',mint='#86f4bf',red='#ff857f',gray='#a5a7b1',panel='#202125',
cl=x=>Math.max(0,Math.min(1,x)),ease=x=>1-(1-cl(x))**4,S=Math.sin,C=Math.cos;
function group(x,y,z,a,fn,r=0){if(a<=0||z<=0)return;c.save();c.translate(x,y);c.scale(z,z);c.rotate(r);c.globalAlpha*=cl(a);fn();c.restore()}
function box(x,y,w,h,b,r=0,outline){c.beginPath();c.roundRect(x,y,w,h,r);c.fillStyle=b;c.fill();if(outline){c.strokeStyle=outline;c.lineWidth=2;c.stroke()}}
function txt(s,x,y,n,b=paper,w=550,align='center',mono=false){
 c.font=w+' '+n+'px '+(mono?'Consolas, monospace':'Inter');c.textAlign=align;c.textBaseline='middle';c.letterSpacing=mono?'0px':(-n*.045)+'px';c.fillStyle=b;c.fillText(s,x,y)}
function tag(s,x,y,b=mint,n=27,align='center'){txt(s,x,y,n,b,500,align,true)}
function path(points,b,w){c.beginPath();for(let [x,y] of points)c.lineTo(x,y);c.lineJoin=c.lineCap='round';c.lineWidth=w;c.strokeStyle=b;c.stroke()}
function check(x,y,b=mint){path([[x-13,y],[x-4,y+9],[x+14,y-11]],b,5)}
function halo(){group(0,0,1,1,()=>{c.scale(1,.37);let g=c.createRadialGradient(0,0,360,0,0,840);g.addColorStop(0,ink);g.addColorStop(1,"#10111400");box(-850,-850,1700,1700,g)})}
function logo(x,y,w){c.drawImage(assets[1],x-w/2,y-w/9,w,w/4.503)}
function head(s,t,y=198,b=paper,n=94){
 let words=s.split(' '),width=a=>{txt(a,0,-500,n,b,620);return c.measureText(a).width},x=960-width(s)/2;
 words.forEach((a,i)=>{let k=ease((t-i*.055)*2);group(x,y+65*(1-k),1,k,()=>txt(a,0,0,n,b,620,'left'));x+=width(a+' ')})}
function field(t,power=1){
 for(let j=0;j<42;j++){
 let a=j*.15+t*.18;c.beginPath()
 for(let i=-1;i<=101;i++){
 let u=i/100,y=540+S(u*5+t*.66+a*.44)*210+C(u*7-a)*110+ (j-21)*11
 c.lineTo(u*1920,y)}
 c.strokeStyle='rgba(113,248,192,'+(.11*power)+')';c.lineWidth=1.6;c.stroke()
 }}
function card(x,y,w,h){c.save();c.shadowColor='#0007';c.shadowBlur=60;c.shadowOffsetY=30;box(x,y,w,h,panel,34,'#41434a');c.restore()}
function cursor(x,y){const q=[[x,y],[x+8,y+55],[x+21,y+41],[x+34,y+63],[x+45,y+57],[x+32,y+35],[x+53,y+32],[x,y]];path(q,ink,7);c.fillStyle=paper;c.fill()}
function draw(t){
 box(0,0,1920,1080,ink)
 let u=t%4
 if(t<4){
 field(t,.35)
 head('The free plan costs…',t,255)
 let k=ease((t-1.15)*2),p=ease(t*2)
 group(960,540+90*(1-p),p*(1+.04*t),1,()=>{
 txt('$'+Math.round(29*k),0,0,320,k?red:paper,680)
 })
 if(k)group(960,830,k,1,()=>{box(-187,-42,374,84,'#392024',42);tag('BUG  /  CHECKOUT',0,1,red,31)})
 let z=ease((t-3.55)/.65);if(z)box(960-z*1200,540-z*1200,z*2400,z*2400,mint,z*1200)
 }else if(t<8){
 field(t,1.3)
 let k=ease(u*1.65),h=ease((u-.8)*1.8)
 group(960,540-66*h,.65+.35*k,k,()=>{
 halo()
 logo(0,0,990)})
 group(960,702+40*(1-h),1,h,()=>txt('Your cloud coding agent',0,0,60,mint,490))
 if(u<.48){let r=1200*(1-ease(u/.48));box(960-r,540-r,2*r,2*r,mint,r)}
 }else if(t<12){
 field(t,.55);head('Describe the bug.',u)
 let k=ease(u*2.4),send=ease((u-3.44)*4)
 group(960,587+150*(1-k)-send*100, .92+.08*k-.08*send,k,()=>{
 card(-707,-200,1414,400)
 tag('GitHub  /  shop / checkout     ·     main',-635,-122,gray,31,'left')
 let s='Fix checkout. The free plan shows $29.',a=s.slice(0,Math.floor(cl((u-.44)/2.25)*s.length))
 txt(a,-635,-8,56,paper,490,'left');let x=c.measureText(a).width-630
 if(!send)box(x,-42,4,66,mint)
 let d=1-.16*S(send*Math.PI)
 group(602,108,d,1,()=>{box(-49,-49,98,98,mint,49);path([[-18,-1],[0,-19],[18,-1]],ink,6);path([[0,-18],[0,21]],ink,6)})
 if(u>2.6){let v=ease((u-2.6)/.8);cursor(615+270*(1-v),120+235*(1-v))}})
 }else if(t<18){
 u=t-12;field(t,.25)
 let v=ease((u-1)*1.25)
 group(960-500*v,548,.88+.12*ease(u*2),ease(u*3),()=>{
 for(let i=14;i>=0;i--){
 let p=ease((u-i*.032)*1.7),y=(i-7)*27+(1-p)*680
 group(0,y,1,p,()=>{
 let q=[[0,-152],[285,0],[0,152],[-285,0],[0,-152]]
 path(q,i===0?mint:'#42856d',3);c.fillStyle=i===0?'#254a40':'#162a26';c.fill()
 if(!i)group(0,0,.58,1,()=>{c.transform(1,.5,-1,.5,0,0);c.drawImage(assets[0],-150,-150,300,300)})
 if(i===6||i===10)box(130,70,15,15,mint,8)
 })}})
 group(860+150*(1-v),0,1,v,()=>{
 txt('Zuse works in an',0,240,78,paper,590,'left');txt('isolated sandbox.',0,335,78,mint,590,'left')
 ;['Read checkout.ts','Updated the price logic','Ran checkout tests','All tests passed'].forEach((s,i)=>{
 let f=ease((u-1.75-i*.88)*2.5)
 group(0,505+i*97+38*(1-f),1,f,()=>{check(19,0);tag(s,70,0,i===3?mint:paper,40,'left')})})})
 }else if(t<22){
 u=t-18;box(0,0,1920,1080,paper);head('Review the change.',u,197,ink)
 let k=ease(u*1.9)
 group(960,590+165*(1-k),.96+.04*k+.012*u,k,()=>{
 card(-650,-248,1300,496)
 tag('checkout.ts',-575,-169,paper,36,'left');tag('+1',459,-169,mint,36);tag('−1',549,-169,red,36)
 ;['−  const total = price || 29;','+  const total = price ?? 29;'].forEach((s,i)=>{
 let f=ease((u-.47-i*.6)*2),y=-38+i*105
 box(-610,y-50,1220*f,100,i?'#203d33':'#472b30',10)
 group(-567,y,1,f,()=>tag(s,0,0,i?mint:red,51,'left'))})
 let h=ease((u-1.94)*2);group(0,175,1,h,()=>txt('A price of zero now stays zero.',0,0,38,paper,460))})
 }else if(t<26){
 u=t-22;field(t,.6);head('You decide when to publish.',u,214,paper,88)
 let k=ease(u*2),press=ease((u-2.48)*3),h=ease((u-2.8)*2)
 group(960,575+80*(1-k),1,k,()=>{
 card(-620,-190,1240,380);tag('PULL REQUEST     /     main',-548,-115,gray,30,'left')
 txt('Fix free plan pricing',-548,-14,62,paper,590,'left')
 check(-531,104);txt('Reviewed',-490,104,37,mint,500,'left')
 group(317,99,1-.08*S(press*Math.PI),1,()=>{
 box(-240,-55,480,110,mint,55);txt(h>.5?'Pull request opened':'Publish pull request',0,0,40,ink,620)})
 if(u>1){let a=ease((u-1.1)/1.33);cursor(381+310*(1-a)+120*h,119+325*(1-a)+195*h)}
 })
 }else if(t<28){
 box(0,0,1920,1080,mint);let k=ease((t-26)*2)
 txt('Free plan',960,273,72,ink,550);group(960,543,.72+.28*k,1,()=>txt('$0',0,0,364,ink,690))
 group(960,838,1,k,()=>{check(-186,0,ink);tag('PREVIEW PASSED',29,0,ink,42)})
 }else{
 field(t,.82);let k=ease(u*1.65)
 group(960,475,.8+.2*k,k,()=>{halo();logo(0,0,1020)})
 let f=ease((u-.6)*2);group(960,713+50*(1-f),1,f,()=>txt('From bug report to pull request.',0,0,56,mint,490))
 }
 return canvas.toDataURL('image/jpeg',.965).split(',')[1]
}


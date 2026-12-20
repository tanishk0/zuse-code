const el=document.createElement('canvas'),g=el.getContext('2d',{alpha:false});el.width=1920;el.height=1080
const K='#131314',W='#f8f8f6',B='#294aff',P='#ff559e',V='#7435f5',L='#c0ff34',Y='#ffdc32',A='#58e5ff',N='#232325',O='#ff6737',colors=[B,P,V,L,Y,A,O]
const {sin,cos,PI,abs,floor}=Math,cl=x=>Math.max(0,Math.min(1,x)),e=x=>1-(1-cl(x))**4,p=x=>{x=cl(x);return 1+(x-1)**2*(2.5*x-1)},smooth=x=>cl(x)**2*(3-2*cl(x))
let T
function at(x,y,s,f,r=0){if(s<=0)return;g.save();g.translate(x,y);g.rotate(r);g.scale(s,s);f();g.restore()}
function rect(x,y,w,h,c,r=0){g.fillStyle=c;if(!r)g.fillRect(x,y,w,h);else{g.beginPath();g.roundRect(x,y,w,h,r);g.fill()}}
function bg(c){rect(0,0,1920,1080,c)}
function center(w,h,c,r=0){rect(-w/2,-h/2,w,h,c,r)}
function type(s,x,y,n,c=K,a='center',w=600,m=false){g.font=w+' '+n+'px '+(m?'Consolas':'Inter');g.letterSpacing=m?'0px':-n*.064+'px';g.textAlign=a;g.textBaseline='middle';g.fillStyle=c;g.fillText(s,x,y);return g.measureText(s).width}
function label(s,n,c,b){let w=type(s,0,-3000,n,c);center(w+n*.39,n*1.13,b);type(s,0,-.04*n,n,c)}
function poly(points,c){g.beginPath();points.forEach(([x,y])=>g.lineTo(x,y));g.fillStyle=c;g.fill()}
function pointer(x,y,s=1){at(x,y,s,()=>{g.lineWidth=7;g.strokeStyle=W;poly([[0,0],[3,89],[25,67],[42,100],[60,91],[43,59],[76,56],[0,0]],K);g.stroke()},-.13)}
function sparkle(x,y,s,c){at(x,y,s,()=>{for(let i=-3;i<=3;i++){let h=[7,3,1,1][abs(i)];rect(i-.5,-h/2,1,h,c)}})}
function sprite(map,x,y,s,c){at(x,y,s,()=>map.forEach((row,j)=>[...row].forEach((ch,i)=>{if(ch!='.')rect(i-row.length/2,j-map.length/2,1.02,1.02,({x:c,k:K,w:W,o:O,p:P})[ch])})))}
function buddy(x,y,s,r=0,happy=false){at(x,y,s,()=>{
 sprite(['.....xxx.....','...xxxxxxx...','..xxxxxxxxx..','.xxxxxxxxxxx.','xxxxxxxxxxxxx','xxxxxxxxxxxxx','xxxxxxxxxxxxx','.xxxxxxxxxxx.','..xxxxxxxxx..','....xxxxx....'],0,0,1,Y)
 rect(-4,4,2,1.6,O);rect(2,4,2,1.6,O)
 for(let i of [-1,1]){rect(3*i-1,-1,1.7,happy||T%3<.1?1:3,K);rect(3*i-1,2,2,.8,P)}
 if(happy)rect(-1,1,2,1,K)
 },r)}
function sky(night=false){
 bg(night?N:'#dededf')
 for(let i=0;i<26;i++)sparkle((137+i*317)%1920,50+i*193%725,(night?5:2)+3*sin(i+T*4),i%3?W:Y)
 for(let i=0;i<5;i++)sprite(['...xxx.....','..xxxxx.xx.','.xxxxxxxxxx','xxxxxxxxxxx'],(i*471+T*44)%2280-170,120+i%3*174,19,night?'#38383b':W)
 for(let j=0;j<2;j++)for(let i=0;i<81;i++){let y=24*floor(34+j*6+3*sin(i*.13+j*3+T*.6)+2*cos(i*.21+T*.3));rect(i*24,y,24,1100-y,night?['#454548','#303032'][j]:['#b1b1b5','#919196'][j])}
 for(let i=0;i<26;i++)sparkle(i*173%1920,962+i*41%115,5,i%5?W:P)
}
function confetti(t,count=38){
 for(let i=0;i<count;i++){let a=i*2.4,r=(420+i*61%520)*e(t*1.6)
 at(960+cos(a)*r*1.35,540+sin(a)*r+t*60,1,()=>center(17,42,colors[i%7]),a+t*4)}
}
function toggle(x,y,v,s=1){at(x,y,s,()=>{center(230,122,v>.5?L:K,70);at(-54+108*v,0,1,()=>center(96,96,v>.5?K:W,50))})}
const [icon,wordmark,home,typed,chat,details,review,draft,approve,done]=assets
const ease=x=>{x=cl(x);return x<.5?8*x**4:1-8*(1-x)**4}
function fly(keys){
 let a=keys[0]
 for(let b of keys.slice(1)){
 if(T<b[0])return a.slice(1).map((v,i)=>v+(b[i+1]-v)*ease((T-a[0])/(b[0]-a[0])))
 a=b}
 return a.slice(1)
}
function line(x,y,w,t,c=L){rect(x,y,w*e((T-t)*3),2,c,1)}
function camera(img,keys,overlay=()=>{}){
 let [x,y,z]=fly(keys)
 bg(W)
 const dx=960-x*z,dy=540-y*z
 g.save();g.translate(dx,dy);g.scale(z,z)
 g.save();g.shadowBlur=48;g.shadowOffsetY=23;g.shadowColor='#0003';rect(0,0,1280,720,K,22);g.restore()
 g.beginPath();g.roundRect(0,0,1280,720,22);g.clip()
 g.imageSmoothingQuality="medium";g.drawImage(img,0,0,1280,720);overlay();g.restore()
 return (a,b,hit,visible=1)=>{
 let X=dx+a*z,Y=dy+b*z
 let d=(T-hit)*3.5
 if(d>0&&d<1){g.strokeStyle=B;g.lineWidth=7*(1-d);g.beginPath();g.arc(X,Y,12+66*e(d),0,2*PI);g.stroke()}
 pointer(X,Y,visible*(.77-.17*Math.max(0,1-12*abs(T-hit))))
 }
}
function word(w){g.drawImage(wordmark,-w/2,-w/9,w,w/4.5)}
function title(s,t,x=960,y=77){
 at(x,y,p((T-t)*3),()=>type(s,0,0,58,K))
}
function draw(t){
 T=t;bg(W)
 if(t<2){
 bg(K)
 let h=e((t-.42)*2)
 at(960,535-h*66,.8+.2*p(t*2.6),()=>word(1000))
 at(960,694,p((t-.49)*2.7),()=>label('your cloud coding agent',64,K,L),-.025)
 for(let i=0;i<2;i++)sparkle(252+i*1416,380+i*295,11*p((t-.73-i*.22)*3),i?P:Y)
 }else if(t<8){
 let point=camera(t<4.5?home:typed,[[2,640,324,1.14],[2.9,640,324,1.14],[3.9,784,245,2.84],[4.05,784,245,2.84],[4.98,770,490,3.02],[6.15,770,490,3.02],[7.25,781,513,3.13],[7.6,781,513,3.13],[8.38,640,360,1.3]],()=>{
 if(t>=4.5&&t<6.85){
 let a=cl((t-4.87)/1.68),x=512+Math.round(32*a)*6.93
 rect(x,445,770-x,32,'#1d1e21')
 rect(x,452,1.7,18,L)
 }
 if(t>=3.5&&t<4.5)line(536,301,78,3.5,A)
 })
 if(t<2.93)title('Start with your repo.',1.93)
 if(t>6.27){let k=smooth((t-6.27)/1.12);point(801+207*k,681-108*k,7.5,k)}
 }else if(t<14){
 let point=camera(t<10.5?chat:details,[[8,640,324,1.15],[8.8,640,324,1.15],[9.93,598,235,3.95],[10.55,598,235,3.95],[11.33,567,284,4.62],[12.32,567,284,4.62],[13.42,1025,123,3.57],[13.68,1025,123,3.57],[14.37,640,360,1.36]],()=>{
 if(t>11)line(532,336,121,11.42)
 })
 if(t<8.85)title('Zuse makes the change.',7.92)
 if(t<11.2){let k=smooth((t-9.55)/.87);point(553-147*k,259-25*k,10.5,k*(1-smooth((t-10.64)*3)))}
 if(t>12.32){let k=smooth((t-12.42)*1.08);point(971+98*k,192-155*k,13.5,k)}
 }else if(t<20){
 let point=camera(review,[[14,640,324,1.14],[15.18,640,324,1.14],[16.44,975,301,3.94],[17.68,975,301,3.94],[18.96,1012,487,3.45],[19.65,1012,487,3.45],[20.21,1017,502,4.2]],()=>{
 if(t>=16.5&&t<18.2)line(845,378,190,16.5)
 })
 if(t<15.2)title('Review the diff.',13.94)
 if(t>18){let k=smooth((t-18.15)*.86);point(937+94*k,447+105*k,19.5,k)}
 }else if(t<22){
 let v=smooth((t-20.84)*2.65)
 function world(n){
 sky(n)
 if(n){at(1510,236,1,()=>{center(202,202,Y,105);at(47,-40,1,()=>center(183,183,N,100))})}
 else buddy(1510,210+15*cos(t*6),17,.16,true)
 at(960,535,1,()=>{center(930,266,n?K:W,46);type('Dark mode',-368,0,91,n?W:K,'left');toggle(258,0,v)})}
 world(false);g.save();g.beginPath();g.arc(1218,535,1470*v,0,PI*2);g.clip();world(true);g.restore()
 }else if(t<24.5){
 let point=camera(draft,[[22,640,360,1.31],[22.18,640,360,1.31],[23.1,1011,544,3.48],[23.37,1011,544,3.48],[24,1000,597,3.44]],()=>{})
 let k=smooth((t-23.12)*1.27);point(1022-183*k,595+100*k,24,k)
 }else if(t<28){
 let point=camera(approve,[[24.5,976,498,3.28],[24.65,976,498,3.28],[25.52,962,376,3.96],[26,962,376,3.96],[27.1,953,544,3.97],[27.56,953,544,3.97],[28.38,640,360,1.24]],()=>{
 if(t>25)line(784,308,170,25.02,Y)})
 let k=smooth((t-26.1)*.9);point(1004-137*k,480+128*k,27.5,k)
 }else if(t<30){
 camera(done,[[28,640,360,1.32],[28.85,1004,367,3.46],[29.78,1004,367,3.46]],()=>{
 line(793,393,64,28.88,L)})
 if(t>28.88){let d=p((t-28.88)*2.8);sparkle(104,256,13*d,L);sparkle(1742,722,10*d,Y)}
 }else{
 bg(K);at(960,464,.73+.27*p((t-30)*2.7),()=>word(1100))
 at(960,699,p((t-30.32)*3.5),()=>label('From idea to pull request.',62,K,L),-.023)
 for(let i=0;i<8;i++){
 let a=PI*i/4+.11*(t-30)
 sparkle(960+864*cos(a),540+436*sin(a),10*p((t-30.17-i*.04)*3),[Y,W,P,W][i%4])}
 }
 return el.toDataURL('image/jpeg',.968).split(',')[1]
}



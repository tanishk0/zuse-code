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
const beat=60/160
// One half-beat of travel. The incoming shot lands on the kick.
function wipe(end,c,accent){
 let v=(T/beat-end+0.5)*2
 if(v<=0)return
 for(let i=0;i<18;i++){
 let x=60*floor(36*smooth(v)-3+3*sin(i*47))
 if(x>0){rect(0,i*60,x,60,c);if(i%4===1)rect(x-60,i*60,60,60,accent)}
 }}
function file(name,c){center(328,236,'#bbb',22);center(322,230,'#fff',22);rect(-140,-91,78,68,c,10);type('</>',-101,-59,30,K);type(name,-134,44,39,K,'left');rect(-134,83,214,7,'#d9d9d9',4)}
function chip(s,b,c=K){center(400,97,b,54);type(s,0,-2,43,c)}
function tick(x,y,s,c){at(x,y,s,()=>poly([[-29,0],[-19,-10],[-6,3],[20,-24],[30,-14],[-6,23]],c))}
function logo(w){g.drawImage(assets[1],-w/2,-w/9,w,w/4.5)}
function draw(t){
 T=t
 const b=t/beat, pulse=cos(2*PI*b)*.5+.5
 const pop=(hit,d=.85)=>p((b-hit)/d+.62)
 const click=hit=>1-.14*Math.max(0,1-abs(b-hit)*3)**2
 if(b<8){
 bg(W)
 for(let i=0;i<15;i++){
 let x=i*138+2,y=824-30*cos(PI*(b-i*.25)),s=pop(2+abs(i-7)*.25)
 at(x,y,s,()=>{if(i===7)buddy(0,0,11,.12,true);else if(i%3===0)sparkle(0,0,14,i%2?P:B);else type(['{}','<>','//','++'][i%4],0,0,85,i%4?K:'#888')},.15*sin(i+b*PI/2))}
 at(960,344+175*(1-e(b*1.7)),1,()=>type('your next feature',0,0,164))
 at(960,532+820*(1-e((b-.3)*1.5)),1,()=>{type('starts',-254,0,169);at(245,4,pop(1),()=>label('here.',169,W,B),-.045)})
 at(216,162,pop(3),()=>{center(243,138,'#e6e6e6');buddy(0,0,10,.15)},-.12)
 at(1706,214,pop(4),()=>toggle(0,0,smooth((b-4.75)*2)),.2)
 wipe(8,K,B)
 }else if(b<16){
 bg(K)
 at(960,540,.82+.18*e((b-8)*1.5)+.08*smooth(b-14),()=>{
 buddy(-626,-182-13*cos(b*PI),19,-.18,true)
 for(let i=0;i<4;i++)sparkle(350+i*118,-210+42*sin(i+b*PI/2),(10+i)*pop(9+i),i%2?W:P)
 center(1620,232,W,122)
 type('+',-700,-5,90,K)
 let str='Add dark mode to my app.'.slice(0,Math.max(0,1+floor((t-3.27)/.066)))
 let w=type(str,-590,0,82,K,'left',500)
 if(b<14)rect(-588+w,-49,7,98,B)
 at(684,0,click(14),()=>{center(172,172,L,90);type('↑',0,-7,102)})
 let k=smooth((b-12)*.59);pointer(-379+1080*k,235-216*k,click(14))
 })
 wipe(16,'#282829',L)
 }else if(b<24){
 bg('#282829')
 if(b<18.72){
 at(700,540,1+.04*pulse,()=>g.drawImage(assets[0],-133,-133,266,266))
 let step=(b-16)*2
 ;['read','build','test','fix','review','ship'].forEach((s,i)=>{let y=(i-Math.min(5,floor(step)+smooth((step%1-.25)/.75)))*162;g.globalAlpha=.2+.8*Math.max(0,1-abs(y)/170);type(s,850,540+y,139,abs(y)<70?L:W,'left')});g.globalAlpha=1
 }else{
 at(960,540-68*smooth(b-19),.74+.26*pop(19,.46),()=>logo(1070))
 at(960,697,pop(20),()=>label('your cloud coding agent',68,K,L),-.025)}
 wipe(24,W,P)
 }else if(b<32){
 bg(W)
 let zoom=1+.68*smooth((b-31)*1.5)
 at(960,540,zoom,()=>{
 for(let i=0;i<12;i++){
 let a=i*PI/6+(b-24)*PI/16,r=1.8-.8*e((b-24)*.66)
 at(cos(a)*780*r,sin(a)*444*r,(.72+.16*sin(a))*(1+.05*pulse),()=>file(['App.tsx','theme.css','index.html','styles.css','Nav.tsx','app.test.ts','Menu.tsx','main.ts','Card.tsx','base.css','Button.tsx','Home.tsx'][i],i%2?'#dedede':[A,P,Y][i/2%3]),.3*sin(a*3))}
 type('Zuse reads',0,-68,115);at(0,60,pop(25),()=>type('your repo.',0,0,115))
 })
 wipe(32,K,Y)
 }else if(b<42){
 bg(K)
 type('It writes code',120,316,112,W,'left')
 at(430,463,pop(33),()=>label('and tests it',108,K,L),-.04)
 at(120,619,pop(34),()=>{type('in an isolated',0,0,90,W,'left',480);type('sandbox.',0,106,90,W,'left',480)})
 at(1390,541,.8+.2*e(b-32),()=>{
 for(let i=3;i>=0;i--){
 let spread=e(b-32)
 at(i*24*spread,-i*32*spread,1,()=>{center(735,550,[W,'#777','#444',P][i],24);if(!i){
 rect(-368,-275,736,84,'#303033',22);rect(-368,-230,736,40,'#303033')
 for(let j=0;j<3;j++)rect(-325+j*37,-242,21,21,[P,Y,L][j],12)
 ;['$ edit theme.css','+ .dark {','    --surface: #131314;','  }','$ npm test'].forEach((s,j)=>type(s.slice(0,Math.ceil(s.length*cl((b-32.5-j)*2))),-315,-130+j*67,43,K,'left',600,true))
 at(0,211,pop(39),()=>chip('tests passed',L))
 }})}
 buddy(245,-348-14*cos(b*PI),17,.14,b>=39)
 })
 wipe(42,W,L)
 }else if(b<52){
 bg(W)
 at(960,207+60*(1-e(b-42)),1,()=>type('Check the changes.',0,0,123))
 at(960,616,.8+.2*e(b-42)+.012*(b-42),()=>{
 center(1310,510,K,31)
 type('theme.css',-576,-171,49,W,'left');type('−1   +1',565,-171,43,L,'right')
 ;['−   background: white;','+   background: var(--surface);'].forEach((s,i)=>{
 let f=e((b-42.5-i*2)*1.45)
 rect(-600,-83+i*119,1200*f,110,i?'#253028':'#35262b',9)
 type(s.slice(0,Math.ceil(s.length*f)),-560,-28+i*119,54,i?L:'#ff9cc7','left',500,true)})
 })
 at(1470,837,pop(48)*click(51),()=>chip('View preview',B,W),-.05)
 let v=smooth((b-48.6)*.46)
 pointer(1900-360*v,1100-250*v,click(51))
 wipe(52,'#dededf',B)
 }else if(b<62){
 let k=smooth(b-56.5)
 sky(false)
 function scene(n){
 if(n){sky(true);at(1490,237,1,()=>{center(226,226,Y,120);at(54,-40,1,()=>center(198,198,N,110))})}
 else buddy(1490,225-10*cos(b*PI),19,.15,true)
 at(960,507,1,()=>{center(969,300,n?K:W,48);type('Dark mode',-391,0,91,n?W:K,'left');toggle(263,0,k,click(56.5))})
 }
 scene(false);g.save();g.beginPath();g.arc(1245,510,k*1500,0,PI*2);g.clip();scene(true);g.restore()
 let v=smooth((b-53)*.33);pointer(1660-391*v+360*k,951-432*v+330*k,click(56.5))
 wipe(62,K,Y)
 }else if(b<72){
 bg(K)
 at(960,310,.75+.25*e((b-62)*2),()=>type('You decide',0,0,147,W))
 at(960,478,pop(63),()=>type('when to publish.',0,0,141,W))
 at(960,586,pop(64),()=>center(417,14,Y,7),-.022)
 let d=smooth((b-68)*2)
 at(960,768,pop(64)*click(68),()=>{center(665,145,b>=68?L:W,78);type(b>=68?'Pull request opened':'Publish pull request',0,-2,56)})
 if(b>=68){confetti(t-25.5);buddy(287,630-46*cos(b*PI),24*pop(68),-.21,true);tick(1590,650,4*pop(68),L)}
 let v=smooth((b-65)*.39);pointer(1670-v*556,1070-v*288+290*d,click(68))
 wipe(72,'#222223',L)
 }else{
 bg('#222223')
 for(let i=0;i<16;i++){let a=i*PI/8+.06*(b-72),x=cos(a)*892,y=sin(a)*492
 at(960+x,540+y,pop(73+i%4*.5),()=>{
 if(i%8===0)buddy(0,0,12,.2,true)
 else if(i%2)sparkle(0,0,13+2*pulse,i%4===1?P:W)
 else type(['{}','</>','++'][i%3],0,0,91,'#a4a4a5')
 },.18*sin(i+b*PI/2))}
 at(960,466,.65+.35*pop(73,1.6),()=>logo(1100))
 at(960,700,pop(74),()=>label('From idea to pull request.',68,K,L),-.028)
 }
 return el.toDataURL('image/jpeg',.97).split(',')[1]
}


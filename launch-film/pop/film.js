const el=document.createElement('canvas'),g=el.getContext('2d',{alpha:false});el.width=1920;el.height=1080
const K='#161329',W='#fffcf4',B='#294aff',P='#ff559e',V='#7435f5',L='#c0ff34',Y='#ffdc32',A='#58e5ff',N='#24166a',O='#ff6737',colors=[B,P,V,L,Y,A,O]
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
 for(let i of [-1,1]){rect(3*i-1,-1,1.7,happy||T%2.6<.1?1:3,K);rect(3*i-1,2,2,.8,P)}
 if(happy)rect(-1,1,2,1,K)
 },r)}
function sky(night=false){
 bg(night?N:A)
 for(let i=0;i<26;i++)sparkle((137+i*317)%1920,50+i*193%725,(night?5:2)+3*sin(i+T*4),i%3?W:Y)
 for(let i=0;i<5;i++)sprite(['...xxx.....','..xxxxx.xx.','.xxxxxxxxxx','xxxxxxxxxxx'],(i*471+T*44)%2280-170,120+i%3*174,19,night?'#5136b9':W)
 for(let j=0;j<2;j++)for(let i=0;i<81;i++){let y=24*floor(34+j*6+3*sin(i*.13+j*3+T*.6)+2*cos(i*.21+T*.3));rect(i*24,y,24,1100-y,night?[V,B][j]:['#26ce88',L][j])}
 for(let i=0;i<26;i++)sparkle(i*173%1920,962+i*41%115,5,i%2?P:W)
}
function confetti(t,count=38){
 for(let i=0;i<count;i++){let a=i*2.4,r=(420+i*61%520)*e(t*1.6)
 at(960+cos(a)*r*1.35,540+sin(a)*r+t*60,1,()=>center(17,42,colors[i%7]),a+t*4)}
}
function toggle(x,y,v,s=1){at(x,y,s,()=>{center(230,122,v>.5?L:K,70);at(-54+108*v,0,1,()=>center(96,96,v>.5?K:W,50))})}
function wipe(t,c){if(t<0||t>.5)return
 for(let j=0;j<18;j++){let w=60*floor(46*cl(t*2)-7+6*sin(j*47));rect(0,j*60,Math.max(0,w),60,c)}}
function file(name,c){center(322,230,W,22);rect(-140,-91,78,68,c,10);type('</>',-101,-59,30,K);type(name,-134,44,39,K,'left');rect(-134,83,214,7,'#dddaf0',4)}
function chip(s,b,c=K){center(400,97,b,54);type(s,0,-2,43,c)}
function tick(x,y,s,c){at(x,y,s,()=>poly([[-29,0],[-19,-10],[-6,3],[20,-24],[30,-14],[-6,23]],c))}
function logo(w){g.drawImage(assets[1],-w/2,-w/9,w,w/4.5)}
function draw(t){
 T=t;let u=t
 if(t<3){
 bg(W)
 for(let i=0;i<15;i++){
 let x=i*138+2,y=824+38*sin(i+t*5),s=p((t-.45-i*.038)*2.8)
 at(x,y,s,()=>{if(i===7)buddy(0,0,11,.12,true);else if(i%3===0)sparkle(0,0,14,colors[i%7]);else type(['{}','<>','//','++'][i%4],0,0,85,colors[i%7])},.15*sin(i+t*3))}
 at(960,344+250*(1-e(t*2.8)),1,()=>type('your next feature',0,0,164))
 at(960,532+850*(1-e((t-.12)*2.6)),1,()=>{type('starts',-254,0,169);at(245,4,p((t-.3)*3),()=>label('here.',169,W,B),-.045)})
 at(216,162,p((t-.64)*2.6),()=>{center(243,138,A);buddy(0,0,10,.15)},-.12)
 at(1706,214,p((t-.91)*3),()=>toggle(0,0,smooth((t-1.7)*4)),.2)
 wipe(t-2.5,V)
 }else if(t<6){
 u=t-3;bg(V)
 at(960,540, .65+.35*e(u*2.6)+.2*smooth((u-2.12)*1.3),()=>{
 buddy(-626,-182+sin(t*8)*12,19,-.18,true)
 for(let i=0;i<4;i++)sparkle(350+i*118,-210+60*sin(i+t*4),10+i, i%2?Y:P)
 center(1620,232,W,122)
 type('+',-700,-5,90,K)
 let str='Add dark mode to my app.'.slice(0,floor(24*cl((u-.27)/1.58)))
 let w=type(str,-590,0,82,K,'left',500)
 if(u<2.35)rect(-588+w,-49,7,98,B)
 at(684,0,1-.18*sin(PI*cl((u-2.34)*4)),()=>{center(172,172,L,90);type('↑',0,-7,102)})
 let k=smooth((u-1.48)*1.3);pointer(-379+1080*k,235-216*k)
 })
 wipe(u-2.5,B)
 }else if(t<9){
 u=t-6;bg(B)
 let h=e((u-.95)*1.55)
 at(960,540-68*h,1,()=>{
 at(-260*(1-h),0,h?0:1,()=>g.drawImage(assets[0],-133,-133,266,266))
 if(!h){g.save();g.beginPath();g.rect(-120,-540,900,1080);g.clip()
 ;['read','build','test','fix','review','ship'].forEach((s,i)=>{let y=(i-4*e(u))*162-1140*h;g.globalAlpha=.2+.8*Math.max(0,1-abs(y)/170);type(s,-110,y,139,W,'left')});g.restore()}
 if(h){center(1200,330,B);at(0,0,.42+.58*h,()=>logo(1070))}
 })
 at(960,697,p((u-1.33)*2.6),()=>label('your cloud coding agent',68,K,L),-.025)
 wipe(u-2.5,P)
 }else if(t<12){
 u=t-9;bg(P)
 let zoom=1+4*smooth((u-2.34)*1.55)
 at(960,540,zoom,()=>{
 for(let i=0;i<12;i++){
 let a=i*PI/6+u*.52,r=1.8-.8*e(u*1.75)
 at(cos(a)*790*r,sin(a)*444*r,.72+.16*sin(a),()=>file(['App.tsx','theme.css','index.html','styles.css','Nav.tsx','app.test.ts','Menu.tsx','main.ts','Card.tsx','base.css','Button.tsx','Home.tsx'][i],colors[i%7]),.3*sin(a*3))}
 type('Zuse reads',0,-68,115);type('your repo.',0,60,115)
 })
 wipe(u-2.5,K)
 }else if(t<16){
 u=t-12;bg(K)
 type('It writes code',120,316,112,W,'left')
 at(430,463,p((u-.34)*2.5),()=>label('and tests it',108,K,L),-.04)
 type('in an isolated',120,619,90,W,'left',480);type('sandbox.',120,725,90,W,'left',480)
 at(1390,541,p(u*1.8),()=>{
 for(let i=3;i>=0;i--){
 at(i*24,-i*32,1,()=>{center(735,550,[W,A,P,Y][i],24);if(!i){
 rect(-368,-275,736,84,B,22);rect(-368,-230,736,40,B)
 for(let j=0;j<3;j++)rect(-325+j*37,-242,21,21,[P,Y,L][j],12)
 ;['$ edit theme.css','+ .dark {','    --surface: #161329;','  }','$ npm test'].forEach((s,j)=>type(s.slice(0,floor(30*cl(u-.36-j*.35))),-315,-130+j*67,43,K,'left',600,true))
 at(0,211,p((u-2.58)*3),()=>chip('tests passed',L))
 }})}
 buddy(245,-348+14*sin(t*6),17,.14,u>2.5)
 })
 wipe(u-3.5,L)
 }else if(t<20){
 u=t-16;bg(L)
 at(960,207+60*(1-e(u*2)),1,()=>type('Check the changes.',0,0,123))
 at(960,616,.78+.22*e(u*2)+.04*u,()=>{
 center(1310,510,K,31)
 type('theme.css',-576,-171,49,W,'left');type('−1   +1',565,-171,43,L,'right')
 ;['−   background: white;','+   background: var(--surface);'].forEach((s,i)=>{
 let f=e((u-.45-i*.5)*2.7)
 rect(-600,-83+i*119,1200*f,110,i?'#164c44':'#54223c',9)
 type(s.slice(0,Math.ceil(s.length*f)),-560,-28+i*119,54,i?L:'#ff9cc7','left',500,true)})
 })
 let v=e((u-1.7)*1.7)
 at(1470,1090-264*v,v,()=>chip('View preview',B,W),-.05)
 pointer(1900-360*v,1100-250*v)
 wipe(u-3.5,A)
 }else if(t<23.5){
 u=t-20;let k=smooth((u-1.17)*3.7)
 sky(false)
 function scene(n){
 if(n){sky(true);at(1490,237,1,()=>{center(226,226,Y,120);at(54,-40,1,()=>center(198,198,N,110))})}
 else buddy(1490,225+10*sin(t*4),19,.15,true)
 at(960,507,1,()=>{center(969,300,n?K:W,48);type('Dark mode',-391,0,91,n?W:K,'left');toggle(263,0,k)})
 }
 scene(false);g.save();g.beginPath();g.arc(1245,510,k*1500,0,PI*2);g.clip();scene(true);g.restore()
 let v=e((u-.15)*1.37);pointer(1660-391*v+360*k,951-432*v+330*k)
 wipe(u-3,B)
 }else if(t<27){
 u=t-23.5;bg(B)
 at(960,310,p(u*2.6),()=>type('You decide',0,0,147,W))
 at(960,478,p((u-.19)*2.6),()=>label('when to publish.',141,K,Y),-.022)
 let d=cl((u-1.94)*4)
 at(960,768,1-.08*sin(PI*d),()=>{center(665,145,d>.5?L:W,78);type(d>.5?'Pull request opened':'Publish pull request',0,-2,56)})
 if(d>.5){confetti(u-2.05);buddy(287,630+sin(t*8)*46,24,-.21,true);tick(1590,650,4,L)}
 let v=e((u-.68)*.86);pointer(1670-v*556,1070-v*288+290*d)
 wipe(u-3,V)
 }else{
 u=t-27;bg(V)
 for(let i=0;i<16;i++){let a=i*PI/8+.16*u,x=cos(a)*892,y=sin(a)*492
 at(960+x,540+y,p((u-i*.026)*2.5),()=>{
 if(i%4===0)buddy(0,0,12,.2,true)
 else if(i%2)sparkle(0,0,14,colors[i%7])
 else type(['{}','</>','++'][i%3],0,0,91,W)
 },.18*sin(i+t*4))}
 at(960,466,p(u*2.1),()=>logo(1100))
 at(960,700,p((u-.44)*2.4),()=>label('From idea to pull request.',68,K,L),-.028)
 }
 return el.toDataURL('image/jpeg',.97).split(',')[1]
}


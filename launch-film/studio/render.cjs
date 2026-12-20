const fs=require('fs'), {spawn}=require('child_process'),{once}=require('events');
process.chdir(__dirname);
(async()=>{
 const b=await require('playwright').chromium.launch({channel:'chrome',args:['--disable-background-timer-throttling']});
 try{
 const p=await b.newPage();
 const url=(path,type)=>'data:'+type+';base64,'+fs.readFileSync(path).toString('base64');
 await p.evaluate(async ([font,...imgs])=>{
 document.fonts.add(await new FontFace('Inter','url('+font+')',{weight:'100 900'}).load());
 window.assets=await Promise.all(imgs.map(async src=>{let i=new Image();i.src=src;await i.decode();return i}))
 },[url('../../node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2','font/woff2'),...['icon','logo'].map(k=>url('../../web/src/assets/zuse-code-'+k+'.svg','image/svg+xml')),...'home typed chat details review draft approve done'.split(' ').map(k=>url(k+'.png','image/png'))]);
 await p.addScriptTag({path:'film.js'});
 const frame=async t=>Buffer.from(await p.evaluate(t=>draw(t),t),'base64');
 if(process.argv[2]){
 for(const t of process.argv.slice(2))fs.writeFileSync(t+'.jpg',await frame(+t));return}
 const f=spawn('ffmpeg',['-loglevel','error','-y','-f','image2pipe','-framerate','60','-vcodec','mjpeg','-i','-','-i','score.wav','-c:v','libx264','-threads','6','-preset','veryfast','-crf','15','-pix_fmt','yuv420p','-c:a','aac','-b:a','256k','-movflags','+faststart','Zuse-Code-Studio.mp4'],{stdio:['pipe','inherit','inherit']});
 for(let i=0;i<1920;i++){if(!f.stdin.write(await frame(i/60)))await once(f.stdin,'drain');if(i%120===0)console.log(i)}
 f.stdin.end();if((await once(f,'close'))[0])throw Error('encode')
 }finally{await b.close()}
})()




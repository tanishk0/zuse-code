process.chdir(__dirname)
const fs=require('fs'),ts=require('typescript')
let code=fs.readFileSync('../../test/ui/workspace.spec.ts','utf8').split('test("repository selection')[0]
.replaceAll('tanis/zuse-code','studio/orbit').replaceAll('tanis','studio').replaceAll('Fix the parser edge case and run the tests.','Add dark mode and run the tests.').replaceAll('Fix the parser edge case','Add dark mode').replaceAll('parser.ts','theme.css').replaceAll("return input.trim();","  background: white;").replaceAll("return input?.trim() ?? '';","  background: var(--surface);").replaceAll('I found an empty-input case. ','I updated the theme to follow your system settings. ').replaceAll('The fix is saved and the tests passed.','Dark mode is ready. All 12 tests passed.').replaceAll('Fixed the empty-input case.','Use the system color scheme for dark mode.').replaceAll('3 tests','12 tests').replaceAll('coding-model','Zuse').replaceAll('zuse/${sid}','zuse/dark-mode')
const {fixture,sid}=new Function('exports',ts.transpile(code,{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022})+';return {fixture,sid}')({})
;(async()=>{
const b=await require('playwright').chromium.launch({channel:'chrome'})
try{
let page=await b.newPage({baseURL:'http://localhost:5188',viewport:{width:1280,height:720},deviceScaleFactor:3})
page.setDefaultTimeout(3500)
await page.route('**/*',r=>{let path=new URL(r.request().url()).pathname;return r.fulfill({path:'../../web/dist'+(path.startsWith('/assets/')?path:'/index.html')})})
let state=await fixture(page)
const button=name=>page.getByRole('button',{name,exact:true})
async function shot(name){
 await page.waitForTimeout(400);await page.evaluate(()=>document.fonts.ready)
 await page.screenshot({path:name+'.png',animations:'disabled'})
 if(false)console.log(name,await page.locator('button:visible,textarea:visible,select:visible').evaluateAll(els=>els.map(el=>{let {x,y,width,height}=el.getBoundingClientRect();return (el.ariaLabel||el.innerText).slice(0,19)+':'+Math.round(x+width/2)+' '+Math.round(y+height/2)}).join('|')))
}
const saved=state.sessions;state.sessions=[]; await page.goto('/')
await page.getByLabel('GitHub connection').selectOption('7')
await page.getByRole('combobox',{name:'Repository',exact:true}).selectOption('studio/orbit')
await button('Load branches').click()
await shot('home')
await page.getByLabel('Task instruction').fill('Add dark mode and run the tests.')
await shot('typed')
state.sessions=saved;await page.goto('/chat/'+sid)
await button('Create PR').waitFor()
await shot('chat');await page.getByText('Running',{exact:true}).first().click({timeout:500}).catch(()=>{});await shot('details')
await button('Review').click()
await shot('review')
if(await button('Create PR').isVisible())await button('Create PR').click()
await page.getByLabel('PR title').fill('Add dark mode')
await page.getByLabel('Description').fill('Follow the system color scheme. All 12 tests passed.')
await button('Review PR').scrollIntoViewIfNeeded();await shot('draft')
await button('Review PR').evaluate(el=>el.click());await shot('plan');console.log(await page.locator('body').innerText())
if(await page.getByRole('checkbox').count())await page.getByRole('checkbox').check()
await shot('approve')
await button('Approve & create PR').click()
await shot('done')
}finally{await b.close()}
})()



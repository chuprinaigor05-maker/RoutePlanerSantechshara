import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
const browser=await chromium.launch({channel:'chrome'});
try {
 const page=await browser.newPage();
 page.setDefaultTimeout(5000);
 const errors=[];
 page.on('pageerror',e=>errors.push(e.message));
 await page.route('**/*',async route=>{
  const url=new URL(route.request().url());
  if(url.hostname!=='fixture.test')return route.abort();
  const file=url.pathname.slice(1);
  if(file==='js/state.js')return route.fulfill({contentType:'application/javascript',body:`
    export const state={currentUser:{telegram_id:1,role:'admin'},appUsers:[{telegram_id:1,role:'admin',full_name:'QA'}]};
    export const canManageRoute=()=>true,getToday=()=>'',sbRest=async path=>{
      if(window.offline)throw Error('Offline');
      return path.startsWith('cargo_items?')?[{id:1,quantity:2,product_id:3,driver_id:1,products:{name:'Test'.repeat(18)},loaded_at:new Date()}]:[];
    };`});
  const body=await readFile(file,'utf8');
  const html=file==='index.html';
  await route.fulfill({contentType:html?'text/html':file.endsWith('.js')?'application/javascript':'text/css',body:html?body.replace(/<script[^>]*>[\s\S]*?<\/script>/g,''):body});
 });
 await page.goto('http://fixture.test/index.html');
 await page.evaluate(async()=>{
   const ui=await import('/js/ui-cargo.js');
   document.querySelector('.screen.active').classList.remove('active');
   document.querySelector('#screen-cargo').classList.add('active');
   ui.initCargoMemory();await ui.refreshCargo();
   window.offline=true;await ui.refreshCargo();
 });
 assert.match(await page.locator('#cargo-status').innerText(),/Нет связи/);
 assert.equal(await page.locator('#cargo-list article').count(),1);
 for(const width of [320,375,390,430]){
   await page.setViewportSize({width,height:720});
   for(const mode of ['order','warehouse','product'])await page.selectOption('#cargo-mode',mode);
   await page.click('#cargo-list [data-do=item]');
   for(const sel of ['#cargo-dialog','#screen-cargo .scroll-area','.cargo-product']){
     assert.ok(await page.locator(sel).evaluate(e=>e.scrollWidth<=e.clientWidth+1),width+' overflow '+sel);
   }
   await page.click('#cargo-dialog form button');
   console.log(width,'ok');
 }
 assert.deepEqual(errors,[]);
} finally {await browser.close()}

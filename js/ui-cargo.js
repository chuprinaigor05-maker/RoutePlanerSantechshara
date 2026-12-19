import { state, sbRest, canManageRoute, getToday } from './state.js';
import { esc } from './utils.js';

export function cargoLoads(visits, driverId, day) {
  const loads = new Map();
  const add = (ids, wh, name) => {
    const warehouse = Number(wh);
    if (!Number.isSafeInteger(warehouse) || warehouse <= 0 || !Array.isArray(ids)) return;
    for (const raw of ids) {
      const id = Number(raw);
      if (!Number.isSafeInteger(id) || id <= 0) continue;
      if (!loads.has(id)) loads.set(id, new Map());
      loads.get(id).set(warehouse, name || loads.get(id).get(warehouse));
    }
  };
  for (const v of visits || []) if (v.kind === 'warehouse' && v.visit_date === day && Number(v.driver_id) === Number(driverId)) add(v.order_ids, v.warehouse_id, v.warehouse_name);
  if (state.activeRouteDate === day && Number(state.routeOwnerId) === Number(driverId)) {
    for (const s of state.builtRouteSteps || []) if (s.done && s.type === 'warehouse') add(s.orderIds || [s.orderId], s.warehouseId);
  }
  return loads;
}
export function cargoRows(loads, orders) {
  const byId = new Map((orders || []).map(o => [Number(o.id), o]));
  const names = new Map((state.warehouses || []).map(w => [Number(w.id), w.name]));
  const rows = [];
  for (const [id, loaded] of loads) {
    const o = byId.get(id);
    const pickup = o && (o.address === '__WAREHOUSE_PICKUP__' || String(o.address || '').startsWith('📦 Забор со склада'));
    const required = [...new Set((o?.warehouse_ids || []).map(Number))];
    const warehouses = [...loaded].map(([wh, name]) => ({ id: wh, name: names.get(wh) || name || 'Склад №' + wh }));
    const missing = required.filter(wh => !loaded.has(wh));
    let check = '';
    if (!o) check = 'Задача недоступна';
    else if (o.status === 'cancelled' || o.problem === 'refused') check = 'Отказ клиента';
    else if (o.archived_at) check = 'Задача в архиве';
    else if (o.postponed_until && String(o.postponed_until) > String(getToday())) check = 'Доставка перенесена';
    else if (warehouses.some(w => !required.includes(w.id))) check = 'Изменились склады';
    rows.push({ id, warehouses, check, note: o?.note || '', type: pickup && !o.np_send ? 'На завтра' : pickup ? 'Новая почта' : 'Доставка', destination: pickup ? '' : [o?.client_name, o?.address].filter(Boolean).join(' · '), missing: missing.map(wh => names.get(wh) || 'Склад №' + wh) });
  }
  return rows;
}
export function cargoHtml(rows, byWarehouse) {
  const onboard = rows.filter(r => !r.check);
  const review = rows.filter(r => r.check);
  const groups = new Map();
  for (const row of onboard) for (const w of row.warehouses) {
    if (!groups.has(w.id)) groups.set(w.id, { name: w.name, orders: [] });
    groups.get(w.id).orders.push(row);
  }
  const summary = '<div class="card cargo-counts">' + [[onboard.length,'Заказов'],[groups.size,'Складов'],[review.length,'Проверить']].map(([n,l]) => '<div><strong>'+n+'</strong>'+l+'</div>').join('') + '</div>';
  const card = r => '<div class="card"><article class="cargo-order"><strong>Заказ №'+esc(r.id)+'</strong>'+ (r.note ? esc(r.note) : '') + r.warehouses.map(w => esc(w.name)).join('') + '</article></div>';
  return summary + (review.length ? '<h2>Проверить · '+review.length+'</h2>'+review.map(card).join('') : '') + (onboard.length ? '<h2>В машине · '+onboard.length+'</h2>'+onboard.map(card).join('') : '<div class="card empty-state">Нет подтверждённых заказов в машине</div>');
}

let mode='product', rows=[], fleet=[], busy=false, timer, seq=0, target=0, logPage=0, logProduct=0;
const el=id=>document.getElementById(id);
const me=()=>Number(state.currentUser?.telegram_id);
const admin=()=>state.currentUser?.role==='admin'||state.currentUser?.is_admin;
const driver=()=>admin()&&target||me();
const drivers=()=> (state.appUsers||[]).filter(u=>u.is_active!==false && (['admin','driver'].includes(u.role)||u.is_admin));
const person=id=>state.appUsers?.find(u=>Number(u.telegram_id)===Number(id))?.full_name||String(id||'—');
const title=p=>[p?.sku,p?.name].filter(Boolean).join(' · ');
const option=(id,text)=>'<option value="'+esc(String(id))+'">'+esc(text)+'</option>';
const button=(action,id,label)=>'<button type="button" data-do="'+action+'" data-id="'+Number(id)+'">'+esc(label)+'</button>';
function status(msg,err=false){
 const s=el(el('screen-admin')?.classList.contains('active')?'admin-cargo-status':'cargo-status');
 if(s){s.textContent=msg;s.classList.toggle('error',err)}
}
const query='cargo_items?select=*,products(id,sku,name),warehouses(name)&status=eq.loaded&order=updated_at.desc';
const norm=v=>String(v??'').trim().toLowerCase();
const sum=rs=>Number(rs.reduce((n,r)=>n+Math.round(r.quantity*1000),0)/1000);
export function setCargoView(v){mode=v;render(false)}
function render(all){
 const prefix=all?'admin-cargo':'cargo';
 const q=norm(el(prefix+'-search').value);
 const filter=all&&Number(el('fleet-driver').value);
 const data=(all?fleet:rows).filter(r=>(!filter||Number(r.driver_id)===filter)&&norm([title(r.products),r.order_id,r.warehouses?.name,person(r.driver_id),r.driver_id].join(' ')).includes(q));
 const groups=new Map();
 for(const r of data){
  const key=all?person(r.driver_id):mode==='order'?(r.order_id?'Заказ №'+r.order_id:'Без заказа'):mode==='warehouse'?(r.warehouses?.name||'Без склада'):title(r.products)+' · №'+r.product_id;
  if(!groups.has(key))groups.set(key,[]);
  groups.get(key).push(r);
 }
 const counts=[ [sum(data),'единиц'],[new Set(data.map(r=>r.product_id)).size,'позиций'],[new Set(data.map(r=>r.order_id).filter(Boolean)).size,'заказов']];
 el(prefix+'-list').innerHTML='<div class="card cargo-counts">'+counts.map(([v,l])=>'<div><strong>'+v+'</strong>'+l+'</div>').join('')+'</div>'+
 ([...groups].map(([key,rs])=>'<h4>'+esc(key)+' · '+sum(rs)+' шт</h4>'+rs.map(r=>
 '<article class="card cargo-product"><strong>'+esc(title(r.products))+'</strong><p>'+r.quantity+' шт · В машине · '+esc(r.warehouses?.name||'Без склада')+' · '+(r.order_id?'№'+r.order_id:'Без заказа')+'</p><small>'+new Date(r.loaded_at).toLocaleString('ru-RU')+'</small><div class="cargo-actions">'+button('item',r.id,'Действия')+button('history',r.product_id,'История')+'</div></article>').join('')).join('')||'<div class="card empty-state">Груз не найден</div>');
}
async function pages(path){
 let out=[];
 for(let i=0;;i+=250){const part=await sbRest(path+'&limit=250&offset='+i);out.push(...part);if(part.length<250)return out;}
}
export async function refreshCargo(){
 if(!canManageRoute()||!el('screen-cargo')?.classList.contains('active'))return;
 const id=driver(), token=++seq;
 el('cargo-owner').textContent='Машина · '+person(id);
 status('Загрузка…');
 try{
  const result=await pages(query+'&driver_id=eq.'+id);
  if(token!==seq||id!==driver())return;
  rows=result; render(false);status('Синхронизировано');
 }catch{if(token===seq)status('Нет связи. Показаны последние полученные данные.',true)}
}
export async function refreshAdminCargo(){
 if(!admin())return;
 const select=el('fleet-driver'), old=select.value;
 select.innerHTML=option('','Все машины')+drivers().map(u=>option(u.telegram_id,u.full_name)).join('');
 select.value=old;status('Загрузка…');
 try{fleet=await pages(query);render(true);status('Синхронизировано')}catch{status('Не удалось обновить машины',true)}
}
let pending;
async function save(args){
 const signature=JSON.stringify(args);
 if(pending?.signature!==signature)pending={signature,key:crypto.randomUUID()};
 await sbRest('rpc/cargo_v371',{method:'POST',body:JSON.stringify({a:{...args,key:pending.key}})});
 pending=null;
}
function choose(p){
 el('cargo-product-id').value=p?.id||'';
 el('cargo-sku').value=p?.sku||'';
 el('cargo-name').value=p?.name||'';
 el('cargo-product-search').value=title(p);
 el('cargo-product-results').replaceChildren();
}
let lookup=0;
async function search(q,token){
 const box=el('cargo-product-results');
 if(!q)return;
 try{
 const hits=await sbRest('rpc/match_cargo_products?select=id,sku,name,product_warehouses(warehouses(name))&q='+encodeURIComponent(q));
 if(token!==lookup)return;
 const exact=p=>[norm(p.sku),norm(p.name)].includes(norm(q));
 hits.sort((a,b)=>Number(exact(b))-Number(exact(a)));
 box.replaceChildren();
 for(const p of hits.slice(0,10)){
  const b=document.createElement('button');b.className='cargo-suggestion';
  b.textContent=[title(p),'В машине '+sum(rows.filter(r=>r.product_id===p.id)),...(p.product_warehouses||[]).map(w=>w.warehouses?.name)].filter(Boolean).join(' · ');
  b.onclick=()=>choose(p);box.append(b);
 }
 if(!hits.length)box.textContent='Совпадений нет. Заполните артикул или название ниже.';
 }catch{status('Ошибка поиска. Повторите запрос.',true)}
}
async function add(){
 const quantity=Number(el('cargo-quantity').value);
 if(!(quantity>0)||!Number.isFinite(quantity))throw Error('Укажите положительное количество');
 let id=Number(el('cargo-product-id').value);
 if(!id){
  const sku=el('cargo-sku').value.trim()||null,name=el('cargo-name').value.trim()||(!sku&&el('cargo-product-search').value.trim())||null;
  if(!name&&!sku)throw Error('Введите артикул или название');
  const candidates=await sbRest('products?select=id,name,sku,is_active&'+(sku?'sku':'name')+'=ilike.'+encodeURIComponent(sku||name));
  const match=candidates.find(p=>norm(sku?p.sku:p.name)===norm(sku||name));
  if(match&&sku){choose(match);throw Error('Такой артикул уже есть. Проверьте выбранный товар.')}
  if(!confirm((match?'Похожая карточка уже есть. Создать отдельную? ':'Создать товар? ')+title({sku,name})))return;
  const [p]=await sbRest('products',{method:'POST',headers:{Prefer:'return=representation'},body:JSON.stringify({sku,name,created_by:me()})});
  choose(p);id=p.id;
 }
 await save({op:'load',driver:driver(),product:id,qty:quantity,order:Number(el('cargo-order').value)||null,warehouse:Number(el('cargo-warehouse').value)||null});
 choose(null);el('cargo-quantity').value=1;
 await refreshCargo();
}

function dialog(html){
 const d=el('cargo-dialog');
 el('cargo-panel').innerHTML=html;
 if(!d.open)d.showModal();
 d.scrollTop=0;
}
function item(r){
 const actions=[['adjust','Установить остаток'],['deliver','Доставить'],['return','Вернуть на склад'],['remove','Удалить из машины'],['order','Изменить заказ']];
 if(admin())actions.push(['machine','Переместить в машину']);
 dialog('<h3>'+esc(title(r.products))+' · '+r.quantity+' шт</h3><label>Действие<select id="c-action">'+actions.map(a=>option(...a)).join('')+'</select></label><label id="qty-label">Количество<input id="c-qty" type="number" step="0.001" min="0" value="'+r.quantity+'"></label><label hidden id="order-label">Номер заказа (пусто — отвязать)<input type="number" id="c-order" value="'+(r.order_id||'')+'"></label><label hidden id="machine-label">Получатель<select id="c-machine">'+drivers().filter(u=>u.telegram_id!=r.driver_id).map(u=>option(u.telegram_id,u.full_name)).join('')+'</select></label><input id="c-why" placeholder="Причина корректировки"><div class="cargo-actions">'+button('apply',r.id,'Применить')+button('edit',r.product_id,'Карточка товара')+'</div>');
 el('c-action').onchange=e=>{
  const v=e.target.value;
  el('qty-label').hidden=['order','machine'].includes(v);
  el('order-label').hidden=v!=='order';el('machine-label').hidden=v!=='machine';
 };
 el('cargo-panel').dataset.version=r.updated_at;
}
async function catalog(){
 dialog('<h3>Справочник</h3><input id="catalog-q" placeholder="Артикул или название"><div id="catalog-data">Загрузка…</div>');
 const list=await pages('products?select=*&merged_into=is.null&order=id.desc');
 if(!el('catalog-q'))return;
 const draw=()=>{el('catalog-data').innerHTML=list.filter(p=>norm(title(p)).includes(norm(el('catalog-q').value))).map(p=>'<div class="cargo-actions">'+button('edit',p.id,'№'+p.id+' '+title(p)+(p.is_active?'':' · архив'))+'</div>').join('')||'Нет товаров'};
 el('catalog-q').oninput=draw;draw();
}
async function edit(id){
 const [p]=await sbRest('products?select=*&id=eq.'+id);
 dialog('<h3>Товар №'+id+'</h3><label>Артикул<input id="edit-sku"></label><label>Название<input id="edit-name"></label><p>Добавил '+esc(person(p.created_by))+' · '+new Date(p.created_at).toLocaleString('ru-RU')+'</p><div class="cargo-actions">'+button('update',id,'Сохранить')+button('history',id,'История')+(admin()?button(p.is_active?'archive':'restore',id,p.is_active?'В архив':'Восстановить')+'<input id="merge-id" type="number" placeholder="№ основной карточки">'+button('merge',id,'Объединить с основной'):'')+'</div>');
 for(const f of ['name','sku']){el('edit-'+f).value=p[f]||'';el('edit-'+f).disabled=!admin()&&!!p[f]}
}
async function history(product,page=0){
 logProduct=product;logPage=page;
 dialog('<h3>История операций</h3>Загрузка…');
 const labels={adjust:'Остаток',load:'Загрузка',remove:'Удаление',return:'Возврат',deliver:'Доставка',archive:'Архив / восстановление',merge:'Объединение',edit_product:'Карточка',transfer:'Перенос',undo:'Отмена'};
 const list=await sbRest('cargo_movements?select=*,products(sku,name)&order=id.desc&limit=31&offset='+page*30+(product?'&product_id=eq.'+product:'')+(admin()?'':'&driver_id=eq.'+me()));
 dialog('<h3>История · '+(page+1)+'</h3>'+list.slice(0,30).map(m=>'<article><b>'+esc(labels[m.operation]||m.operation)+' · '+esc(title(m.products))+'</b><p>'+esc(person(m.actor_id))+' · '+new Date(m.created_at).toLocaleString('ru-RU')+'</p>'+esc(person(m.driver_id))+' · '+m.quantity_before+' → '+m.quantity_after+' · заказ '+(m.order_id||'—')+' · склад '+(m.warehouse_id||'—')+' '+esc(m.reason||'')+(m.cargo_id?'<div class="cargo-actions">'+button('undo',m.id,'Отменить операцию')+'</div>':'')+'</article><hr>').join('')+'<div class="cargo-actions">'+(page?button('page',page-1,'Новее'):'')+(list.length>30?button('page',page+1,'Старее'):'')+'</div>');
}
function openLoad(d,step){
 target=d;rows=[];render(false);choose(null);
 window.switchTab('cargo');
 el('cargo-warehouse').value=step?.warehouseId||'';
 const ids=step?.orderIds||[step?.orderId].filter(Boolean);
 el('cargo-order').value=ids.length===1?ids[0]:'';
 el('pickup-orders').innerHTML=ids.map(id=>button('bind',id,'№'+id)).join('');
 el('screen-cargo').querySelector('.scroll-area').scrollTop=0;
}
async function handle(act,id){
 const all=el('screen-admin')?.classList.contains('active');
 const r=(all?fleet:rows).find(x=>Number(x.id)===id);
 if(act==='add')return add();
 if(act==='bind'){el('cargo-order').value=id;return}
 if(act==='own'||act==='fleet-add')return openLoad(act==='own'?me():Number(el('fleet-driver').value)||me());
 if(act==='item')return item(r);
 if(act==='catalog')return catalog();
 if(act==='edit')return edit(id);
 if(act==='history')return history(id);
 if(act==='page')return history(logProduct,id);
 let a={product:id};
 if(act==='apply'){
  const op=el('c-action').value;
  const reason=el('c-why').value.trim();
  const qty=Number(el('c-qty').value);
  if(['remove','adjust'].includes(op)&&!reason)throw Error('Укажите причину');
  if(!['order','machine'].includes(op)&&(!el('c-qty').value||qty<0||!Number.isFinite(qty)))throw Error('Проверьте количество');
  a={cargo:id,op,reason,qty,version:el('cargo-panel').dataset.version};
  if(op==='order')Object.assign(a,{op:'transfer',order:Number(el('c-order').value)||null});
  if(op==='machine'){
   if(!el('c-machine').value)throw Error('Нет другой активной машины');
   Object.assign(a,{op:'transfer',target:Number(el('c-machine').value)});
  }
 }else if(act==='update')Object.assign(a,{op:'edit_product',sku:el('edit-sku').value,name:el('edit-name').value});
 else if(act==='merge')Object.assign(a,{op:'merge',target:Number(el('merge-id').value)});
 else if(act==='archive'||act==='restore')Object.assign(a,{op:'archive',active:act==='restore'});
 else if(act==='undo')a={op:'undo',movement:id,reason:'Отмена операции №'+id};
 else return;
 if(!confirm(act==='merge'?'Объединить №'+id+' с №'+a.target+'? Исходная карточка уйдёт в архив.':'Подтвердить действие?'))return;
 await save(a);el('cargo-dialog').close();
 if(all)await refreshAdminCargo();else await refreshCargo();
}
export function initCargoMemory(){
 el('cargo-search').oninput=()=>render(false);
 el('cargo-mode').onchange=e=>setCargoView(e.target.value);
 el('admin-cargo-search').oninput=()=>render(true);
 el('fleet-driver').onchange=()=>render(true);
 el('admin-cargo-refresh').onclick=refreshAdminCargo;
 for(const f of ['product-search','name','sku'])el('cargo-'+f).oninput=e=>{
  if(el('cargo-product-id').value&&f==='product-search'){el('cargo-name').value='';el('cargo-sku').value=''}
  el('cargo-product-id').value='';
  clearTimeout(timer);const token=++lookup;
  el('cargo-product-results').replaceChildren();
  timer=setTimeout(()=>search(e.target.value.trim(),token),350);
 };
 document.addEventListener('click',async e=>{
  const b=e.target.closest('[data-do]');
  if(!b||busy)return;
  busy=true;b.disabled=true;
  try{await handle(b.dataset.do,Number(b.dataset.id))}
  catch(err){alert(String(err.message).match(/"message":"([^"]+)/)?.[1]||err.message)}
  finally{busy=false;b.disabled=false}
 });
 el('tab-cargo').addEventListener('click',()=>{
   const current=state.builtRouteSteps?.find(s=>!s.done);
   openLoad(me(),current?.type==='warehouse'?current:null);
 });
 window.cargoPickup=step=>{if(confirm('Указать товары, загруженные на этом складе?'))openLoad(me(),step)};
}

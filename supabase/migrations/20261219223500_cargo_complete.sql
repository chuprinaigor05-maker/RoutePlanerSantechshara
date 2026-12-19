alter table public.cargo_movements add column cargo_id bigint references public.cargo_items, add column prior jsonb, add column result_row jsonb, add column reverses bigint unique references public.cargo_movements;
create index cargo_audit_idx on public.cargo_movements(cargo_id,id desc);
alter table public.products add column merged_into bigint references public.products;
grant select on public.product_warehouses to authenticated;
revoke insert,update,delete on public.cargo_items,public.cargo_movements,public.product_warehouses,public.order_items from authenticated,anon,public;
revoke update,delete on public.products from authenticated,anon,public;

create function public.cargo_v371(a jsonb) returns bigint language plpgsql security definer set search_path='' as $$
declare
 u bigint:=public.my_tg_id(); admin boolean:=coalesce(public.my_role()='admin',false);
 op text:=a->>'op'; k uuid:=(a->>'key')::uuid; d bigint:=coalesce((a->>'driver')::bigint,u);
 p bigint:=(a->>'product')::bigint; wh bigint:=(a->>'warehouse')::bigint; ord bigint:=(a->>'order')::bigint;
 n numeric:=(a->>'qty')::numeric; why text:=nullif(trim(a->>'reason'),'');
 c public.cargo_items; b public.cargo_items; x public.products; y public.products; m public.cargo_movements;
 prev jsonb; afterrow jsonb; rev bigint; mid bigint; sku1 text:=nullif(trim(a->>'sku'),''); name1 text:=nullif(trim(a->>'name'),'');
begin
 if u is null or not (admin or coalesce(public.my_role()='driver',false)) or k is null then raise exception 'Нет доступа'; end if;
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(k::text,0));
 select * into m from public.cargo_movements where idempotency_key=k;
 if found then
   if m.actor_id is distinct from u then raise exception 'Ключ занят'; end if;
   return m.id;
 end if;
 if n is not null and (n<0 or n<>round(n,3) or n::text in ('NaN','Infinity')) then raise exception 'Проверьте количество'; end if;
 if op in ('edit_product','archive','merge') then
   select * into strict x from public.products where id=p and merged_into is null for update;
   prev:=to_jsonb(x); d:=u;
   if op='edit_product' then
     if not admin and ((x.sku is not null and sku1 is distinct from x.sku) or (x.name is not null and name1 is distinct from x.name) or not x.is_active) then raise exception 'Разрешено только дополнение'; end if;
     if coalesce(sku1,name1) is null then raise exception 'Нужен артикул или название'; end if;
     update public.products set name=name1,sku=sku1,updated_at=clock_timestamp() where id=p returning * into y;
   elsif not admin then raise exception 'Только администратор';
   elsif op='archive' then
     update public.products set is_active=(a->>'active')::boolean,updated_at=clock_timestamp() where id=p returning * into y;
   else
     select * into strict y from public.products where id=(a->>'target')::bigint and id<>p and is_active and merged_into is null for update;
     update public.cargo_items set product_id=y.id,updated_at=clock_timestamp() where product_id=p;
     update public.order_items set product_id=y.id where product_id=p;
     insert into public.product_warehouses as z select y.id,warehouse_id,first_used_at,last_used_at,use_count from public.product_warehouses where product_id=p
       on conflict(product_id,warehouse_id) do update set use_count=z.use_count+excluded.use_count,first_used_at=least(z.first_used_at,excluded.first_used_at),last_used_at=greatest(z.last_used_at,excluded.last_used_at);
     update public.products set is_active=false,merged_into=y.id,updated_at=clock_timestamp() where id=p;
     why:='Объединено с №'||y.id;
   end if;
   afterrow:=to_jsonb(y);
 elsif op='load' then
   if (not admin and d<>u) or not exists(select from public.app_users where telegram_id=d and coalesce(is_active,true) and (role in ('driver','admin') or is_admin)) then raise exception 'Недоступная машина'; end if;
   if n is null or n<=0 then raise exception 'Нужно положительное количество'; end if;
   if ord is not null then perform 1 from public.orders where id=ord and archived_at is null for update; if not found then raise exception 'Заказ недоступен'; end if; end if;
   perform 1 from public.products where id=p and is_active for share;
   if not found then raise exception 'Товар недоступен'; end if;
   insert into public.cargo_items(driver_id,product_id,quantity,warehouse_id,order_id) values(d,p,n,wh,ord) returning * into c;
   if wh is not null then
     insert into public.product_warehouses as z(product_id,warehouse_id,use_count) values(p,wh,1)
     on conflict(product_id,warehouse_id) do update set use_count=z.use_count+1,last_used_at=now();
   end if;
   afterrow:=to_jsonb(c);
 else
   if op='undo' then
     select * into strict m from public.cargo_movements where id=(a->>'movement')::bigint and cargo_id is not null for update;
     rev:=m.id;
   end if;
   select * into strict b from public.cargo_items where id=coalesce(m.cargo_id,(a->>'cargo')::bigint) for update;
   if not admin and b.driver_id<>u then raise exception 'Чужая машина'; end if;
   if a ? 'version' and b.updated_at is distinct from (a->>'version')::timestamptz then raise exception 'Остаток изменился, обновите'; end if;
   c:=b; prev:=to_jsonb(b); d:=b.driver_id; p:=b.product_id; wh:=b.warehouse_id; ord:=b.order_id;
   if op='undo' then
     if m.result_row is distinct from prev or (not admin and (m.actor_id<>u or m.operation='transfer')) then raise exception 'Нельзя отменить эту запись'; end if;
     if m.prior is null then c.quantity:=0;c.status:='removed'; else c:=jsonb_populate_record(b,m.prior); end if;
   elsif b.status<>'loaded' then raise exception 'Уже выгружено';
   elsif op='transfer' then
     if a ? 'target' then
       if not admin or not exists(select from public.app_users where telegram_id=(a->>'target')::bigint and coalesce(is_active,true) and (role in ('driver','admin') or is_admin)) then raise exception 'Нельзя переместить'; end if;
       c.driver_id:=(a->>'target')::bigint;
     else c.order_id:=(a->>'order')::bigint; end if;
   elsif op='adjust' then c.quantity:=n;
   elsif op in ('remove','deliver','return') then
     if coalesce(n,b.quantity)<=0 then raise exception 'Количество должно быть больше нуля'; end if;
     c.quantity:=b.quantity-coalesce(n,b.quantity);
   else raise exception 'Неизвестная операция'; end if;
   if c.quantity is null or c.quantity<0 then raise exception 'Недостаточно товара'; end if;
   if c.quantity=0 then c.status:=case op when 'deliver' then 'delivered' when 'return' then 'returned' else 'removed' end; end if;
   update public.cargo_items set quantity=c.quantity,status=c.status,driver_id=c.driver_id,order_id=c.order_id,updated_at=clock_timestamp() where id=b.id returning * into c;
   afterrow:=to_jsonb(c);
 end if;
 insert into public.cargo_movements(idempotency_key,actor_id,driver_id,product_id,operation,quantity_before,quantity_after,quantity_delta,order_id,warehouse_id,reason,cargo_id,prior,result_row,reverses)
 values(k,u,d,p,op,coalesce(b.quantity,0),coalesce(c.quantity,0),coalesce(c.quantity,0)-coalesce(b.quantity,0),ord,wh,why,c.id,prev,afterrow,rev) returning id into mid;
 return mid;
end $$;
revoke all on function public.cargo_v371(jsonb) from public,anon;
grant execute on function public.cargo_v371(jsonb) to authenticated;

create or replace function public.load_cargo_once(p_key uuid,p_driver bigint,p_product bigint,p_qty numeric,p_order bigint,p_warehouse bigint) returns void language plpgsql set search_path='' as $$
begin perform public.cargo_v371(jsonb_build_object('op','load','key',p_key,'driver',p_driver,'product',p_product,'qty',p_qty,'order',p_order,'warehouse',p_warehouse)); end $$;
create or replace function public.apply_cargo_operation(p_idempotency_key uuid,p_cargo_id bigint,p_operation text,p_quantity numeric default null,p_reason text default null) returns public.cargo_items language plpgsql set search_path='' as $$
declare c public.cargo_items;
begin
 perform public.cargo_v371(jsonb_build_object('op',p_operation,'key',p_idempotency_key,'cargo',p_cargo_id,'qty',p_quantity,'reason',p_reason));
 select * into c from public.cargo_items where id=p_cargo_id;
 return c;
end $$;
create function public.cargo_finish_order() returns trigger language plpgsql security definer set search_path='' as $$
declare r record;
begin
 if new.status='delivered' and old.status is distinct from new.status and (coalesce(new.np_send,false) or (new.address<>'__WAREHOUSE_PICKUP__' and new.address not like '📦 Забор со склада%')) and public.my_role() in ('driver','admin') then
   for r in select id from public.cargo_items where order_id=new.id and driver_id=public.my_tg_id() and status='loaded' order by id for update loop
     perform public.cargo_v371(jsonb_build_object('op','deliver','key',gen_random_uuid(),'cargo',r.id,'reason','Подтверждение заказа №'||new.id));
   end loop;
 end if;
 return new;
end $$;
create trigger cargo_finish_order after update of status on public.orders for each row execute function public.cargo_finish_order();

create function public.match_cargo_products(q text) returns setof public.products language sql stable security invoker set search_path='' as $$
 select p.* from public.products p where p.is_active and trim(q)<>'' and
 (strpos(lower(p.sku),lower(trim(q)))>0 or strpos(lower(p.name),lower(trim(q)))>0)
 order by case when lower(p.sku)=lower(trim(q)) then 0 when lower(p.name)=lower(trim(q)) then 1 else 2 end,p.id limit 20
$$;
revoke all on function public.match_cargo_products(text) from public,anon;
grant execute on function public.match_cargo_products(text) to authenticated;

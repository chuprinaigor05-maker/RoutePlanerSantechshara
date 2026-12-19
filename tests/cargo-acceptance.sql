-- Only on the disposable CI fixture.
set role authenticated;
set request.jwt.claims='{"app_metadata":{"telegram_id":102}}';
do $$
declare p bigint; r bigint; k uuid:=gen_random_uuid(); c bigint;
begin
 insert into products(sku,created_by) values('QA-371',102) returning id into p;
 perform cargo_v371(jsonb_build_object('key',gen_random_uuid(),'op','edit_product','product',p,'sku','QA-371','name','Tap'));
 if not exists(select from products where id=p and name='Tap') then raise exception '08'; end if;
 perform load_cargo_once(k,102,p,1,2,1);
 perform load_cargo_once(k,102,p,1,2,1);
 perform load_cargo_once(gen_random_uuid(),102,p,2,2,2);
 perform load_cargo_once(gen_random_uuid(),102,p,4,null,1);
 perform load_cargo_once(gen_random_uuid(),102,p,5,3,1);
 if (select count(*) from product_warehouses where product_id=p)<>2 or (select sum(quantity) from cargo_items where order_id=2)<>3 then raise exception '05/09/21';end if;
 update orders set status='delivered' where id=1;
 update orders set problem='refused',postponed_until=current_date+1 where id=2;
 if (select sum(quantity) from cargo_items)<>12 then raise exception '25/26';end if;
 update orders set status='delivered',problem=null,postponed_until=null where id=2;
 update orders set status='delivered' where id in(2,3);
 if (select sum(quantity) from cargo_items)<>9 then raise exception '15 pickup';end if;
 update orders set status='new',np_send=true where id=3;
 update orders set status='delivered' where id=3;
 if (select sum(quantity) from cargo_items)<>4 then raise exception '15 route end';end if;
 if (select count(*) from cargo_movements where operation='deliver')<>3 or exists(select from cargo_movements where actor_id is distinct from 102 or quantity_after-quantity_before<>quantity_delta) then raise exception '23'; end if;
end $$;
reset role;
update cargo_items set loaded_at=current_date-interval '1 minute' where status='loaded';
set role authenticated;
set request.jwt.claims='{"app_metadata":{"telegram_id":103}}';
do $$begin
 if exists(select from cargo_items) or exists(select from cargo_movements) then raise exception '19 foreign rows';end if;
 begin update cargo_items set quantity=0;raise exception '27 direct mutation';exception when insufficient_privilege then null;end;
 begin delete from cargo_movements;raise exception '27 delete';exception when insufficient_privilege then null;end;
end $$;
set request.jwt.claims='{"app_metadata":{"telegram_id":104}}';
do $$begin
 if exists(select from cargo_items) then raise exception '19 manager';end if;
 begin perform cargo_v371(jsonb_build_object('key',gen_random_uuid(),'op','load'));raise exception 'manager allowed';exception when raise_exception then if sqlerrm<>'Нет доступа' then raise;end if;end;
end $$;
set request.jwt.claims='{"app_metadata":{"telegram_id":102}}';
do $$begin
 if (select sum(quantity) from cargo_items where status='loaded' and loaded_at<current_date) is distinct from 4::numeric then raise exception '14 carry';end if;
end $$;
select 'inventory, route, rollover and authorization passed';

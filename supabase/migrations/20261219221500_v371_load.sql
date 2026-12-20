alter policy cargo_items_read on public.cargo_items using (public.my_role()='admin' or (public.my_role()='driver' and driver_id=public.my_tg_id()));
alter policy cargo_items_write on public.cargo_items using (public.my_role()='admin' or (public.my_role()='driver' and driver_id=public.my_tg_id())) with check (public.my_role()='admin' or (public.my_role()='driver' and driver_id=public.my_tg_id()));
alter policy cargo_movements_read on public.cargo_movements using (public.my_role()='admin' or (public.my_role()='driver' and driver_id=public.my_tg_id()));
alter policy cargo_movements_insert on public.cargo_movements with check (public.my_role()='admin' or (public.my_role()='driver' and driver_id=public.my_tg_id()));
create or replace function public.load_cargo_once(p_key uuid,p_driver bigint,p_product bigint,p_qty numeric,p_order bigint,p_warehouse bigint)
returns void language plpgsql security invoker set search_path=public,pg_temp as $$
begin
 if p_qty<=0 or p_qty<>round(p_qty,3) then raise exception 'Invalid quantity'; end if;
 perform pg_advisory_xact_lock(hashtextextended(p_key::text,0));
 if exists(select 1 from public.cargo_movements where idempotency_key=p_key and operation='load' and driver_id=p_driver and product_id=p_product and quantity_delta=p_qty and order_id is not distinct from p_order and warehouse_id is not distinct from p_warehouse) then return; end if;
 insert into public.cargo_items(driver_id,product_id,quantity,order_id,warehouse_id) values(p_driver,p_product,p_qty,p_order,p_warehouse);
 insert into public.cargo_movements(idempotency_key,actor_id,driver_id,product_id,operation,quantity_before,quantity_after,quantity_delta,order_id,warehouse_id)
 values(p_key,public.my_tg_id(),p_driver,p_product,'load',0,p_qty,p_qty,p_order,p_warehouse);
end $$;
revoke execute on function public.load_cargo_once(uuid,bigint,bigint,numeric,bigint,bigint) from public,anon;
grant execute on function public.load_cargo_once(uuid,bigint,bigint,numeric,bigint,bigint) to authenticated;
grant select,insert on public.products,public.cargo_movements to authenticated;
grant select,insert,update on public.cargo_items to authenticated;
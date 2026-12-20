create or replace function public.apply_cargo_operation(
  p_idempotency_key uuid,
  p_cargo_id bigint,
  p_operation text,
  p_quantity numeric default null,
  p_reason text default null
) returns public.cargo_items
language plpgsql
security invoker
set search_path = public
as $$
declare c public.cargo_items; existing public.cargo_movements; before_qty numeric; after_qty numeric; next_status text;
begin
  select * into existing from public.cargo_movements where idempotency_key = p_idempotency_key;
  if found then select * into c from public.cargo_items where id = p_cargo_id; return c; end if;
  select * into c from public.cargo_items where id = p_cargo_id for update;
  if not found then raise exception 'cargo item not found'; end if;
  before_qty := c.quantity;
  after_qty := case when p_operation in ('deliver','return','remove') then 0 else coalesce(p_quantity, c.quantity) end;
  if after_qty < 0 then raise exception 'quantity cannot be negative'; end if;
  if p_operation not in ('deliver','return','remove','adjust') then raise exception 'unsupported cargo operation'; end if;
  next_status := case when p_operation='deliver' then 'delivered' when p_operation='return' then 'returned' when p_operation='remove' or after_qty=0 then 'removed' else 'loaded' end;
  update public.cargo_items set quantity=after_qty,status=next_status,updated_at=now() where id=c.id returning * into c;
  insert into public.cargo_movements(idempotency_key,actor_id,driver_id,product_id,operation,quantity_before,quantity_after,quantity_delta,order_id,warehouse_id,reason)
  values (p_idempotency_key,nullif(current_setting('request.jwt.claim.sub',true),'')::bigint,c.driver_id,c.product_id,
    case when p_operation='adjust' then 'adjust' else p_operation end,before_qty,after_qty,after_qty-before_qty,c.order_id,c.warehouse_id,p_reason);
  return c;
end;
$$;
revoke all on function public.apply_cargo_operation(uuid,bigint,text,numeric,text) from public;
grant execute on function public.apply_cargo_operation(uuid,bigint,text,numeric,text) to authenticated;
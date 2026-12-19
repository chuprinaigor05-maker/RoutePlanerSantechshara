create or replace function public.cargo_set_actor()
returns trigger language plpgsql security invoker set search_path=pg_catalog as $$
begin
  if public.my_tg_id() is not null then
    new.actor_id := public.my_tg_id();
  end if;
  return new;
end $$;
create or replace trigger cargo_set_actor before insert on public.cargo_movements
for each row execute function public.cargo_set_actor();
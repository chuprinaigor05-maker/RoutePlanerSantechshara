-- Disposable PostgreSQL only. Minimal v370 dependencies.
create role authenticated;
create role anon;
create table app_users(telegram_id bigint primary key,full_name text,role text,is_active boolean,is_admin boolean);
create table warehouses(id bigint primary key,name text);
create table orders(id bigint primary key,address text,lat numeric,lng numeric,status text,archived_at timestamptz,np_send boolean,problem text,postponed_until date);
create function my_tg_id() returns bigint language sql stable as $$
 select (current_setting('request.jwt.claims',true)::jsonb->'app_metadata'->>'telegram_id')::bigint
$$;
create function my_role() returns text language sql stable as $$
 select case when is_admin then 'admin' else role end from public.app_users where telegram_id=public.my_tg_id() and is_active
$$;
grant select on app_users,warehouses,orders to authenticated;
grant update on orders to authenticated;
insert into app_users values (101,'A','admin',true,true),(102,'B','driver',true,false),(103,'C','driver',true,false),(104,'M','manager',true,false);
insert into warehouses values(1,'A'),(2,'B');
insert into orders values(1,'legacy',0,0,'new'),(2,'delivery',0,0,'new'),(3,'__WAREHOUSE_PICKUP__',0,0,'new');

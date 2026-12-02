-- =====================================================================
--  Фрески: м² — схема базы для Supabase
--  Вставьте ВЕСЬ файл в Supabase → SQL Editor → New query → Run.
--  Скрипт можно запускать повторно (он сначала удаляет старые политики).
-- =====================================================================

-- ---------- Профили (имя для статистики) ----------
create table if not exists public.profiles (
  id uuid primary key references auth.users on delete cascade,
  display_name text not null default '',
  created_at timestamptz not null default now()
);

-- профиль создаётся автоматически при создании пользователя
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, display_name)
  values (new.id, split_part(new.email, '@', 1))
  on conflict (id) do nothing;
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- профили для уже существующих пользователей
insert into public.profiles (id, display_name)
select id, split_part(email, '@', 1) from auth.users
on conflict (id) do nothing;

-- ---------- Настройки (общие цены) ----------
create table if not exists public.settings (
  id int primary key default 1 check (id = 1),
  price_fresco numeric(12,2),      -- цена за 1 м² фрески, тенге (может быть пустой)
  price_handmade numeric(12,2),    -- цена за 1 м² ручной работы, тенге
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users
);
insert into public.settings (id) values (1) on conflict (id) do nothing;

-- ---------- Заказы ----------
create table if not exists public.orders (
  id uuid primary key default gen_random_uuid(),
  order_no text not null,
  owner_id uuid not null default auth.uid() references public.profiles(id) on delete cascade,
  is_shared boolean not null default false,          -- общий заказ (делали вместе)
  client_name text,
  city text,
  work_date date not null default current_date,      -- дата для статистики
  price_fresco numeric(12,2),                         -- цена на момент создания
  price_handmade numeric(12,2),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (owner_id, order_no)
);
create index if not exists orders_work_date_idx on public.orders (work_date);
create index if not exists orders_order_no_idx on public.orders (order_no);

-- ---------- Макеты ----------
create table if not exists public.layouts (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders on delete cascade,
  created_by uuid not null default auth.uid() references public.profiles(id) on delete cascade,
  room text,                       -- помещение («Зал», «Коридор»)
  texture text,                    -- фактура
  widths int[] not null,           -- ширины полотен, мм
  height int not null,             -- высота, мм
  area numeric(10,2) not null default 0,   -- м², считается автоматически
  is_handmade boolean not null default false,
  photo_path text,                 -- путь к фото в Storage
  thumb text,                      -- маленькая миниатюра (data:image/jpeg;base64,...)
  created_at timestamptz not null default now()
);
create index if not exists layouts_order_idx on public.layouts (order_id);

-- площадь = сумма ширин × высота / 1 000 000, округление до 2 знаков
create or replace function public.layouts_calc_area() returns trigger
language plpgsql as $$
begin
  new.area := round((select coalesce(sum(w), 0) from unnest(new.widths) as w)::numeric * new.height / 1000000.0, 2);
  return new;
end $$;
drop trigger if exists layouts_area on public.layouts;
create trigger layouts_area before insert or update on public.layouts
  for each row execute function public.layouts_calc_area();

-- ---------- Права доступа (RLS) ----------
alter table public.profiles enable row level security;
alter table public.settings enable row level security;
alter table public.orders   enable row level security;
alter table public.layouts  enable row level security;

drop policy if exists "profiles read"   on public.profiles;
drop policy if exists "profiles update" on public.profiles;
create policy "profiles read"   on public.profiles for select to authenticated using (true);
create policy "profiles update" on public.profiles for update to authenticated using (id = auth.uid()) with check (id = auth.uid());

drop policy if exists "settings read"   on public.settings;
drop policy if exists "settings update" on public.settings;
create policy "settings read"   on public.settings for select to authenticated using (true);
create policy "settings update" on public.settings for update to authenticated using (true) with check (true);

-- заказ видно владельцу и всем, если он общий
drop policy if exists "orders select" on public.orders;
drop policy if exists "orders insert" on public.orders;
drop policy if exists "orders update" on public.orders;
drop policy if exists "orders delete" on public.orders;
create policy "orders select" on public.orders for select to authenticated using (owner_id = auth.uid() or is_shared);
create policy "orders insert" on public.orders for insert to authenticated with check (owner_id = auth.uid());
create policy "orders update" on public.orders for update to authenticated using (owner_id = auth.uid() or is_shared) with check (true);
create policy "orders delete" on public.orders for delete to authenticated using (owner_id = auth.uid() or is_shared);
-- доступ к таблицам через API (только вошедшим; строки ограничивают правила выше)
grant usage on schema public to authenticated;
grant select, insert, update, delete on public.profiles, public.settings, public.orders, public.layouts to authenticated;
revoke all on public.profiles, public.settings, public.orders, public.layouts from anon;
-- владельца заказа поменять нельзя
revoke update on public.orders from authenticated;
grant update (order_no, is_shared, client_name, city, work_date, price_fresco, price_handmade, updated_at) on public.orders to authenticated;

drop policy if exists "layouts select" on public.layouts;
drop policy if exists "layouts insert" on public.layouts;
drop policy if exists "layouts update" on public.layouts;
drop policy if exists "layouts delete" on public.layouts;
create policy "layouts select" on public.layouts for select to authenticated
  using (exists (select 1 from public.orders o where o.id = order_id and (o.owner_id = auth.uid() or o.is_shared)));
create policy "layouts insert" on public.layouts for insert to authenticated
  with check (created_by = auth.uid() and exists (select 1 from public.orders o where o.id = order_id and (o.owner_id = auth.uid() or o.is_shared)));
create policy "layouts update" on public.layouts for update to authenticated
  using (exists (select 1 from public.orders o where o.id = order_id and (o.owner_id = auth.uid() or o.is_shared)))
  with check (exists (select 1 from public.orders o where o.id = order_id and (o.owner_id = auth.uid() or o.is_shared)));
create policy "layouts delete" on public.layouts for delete to authenticated
  using (exists (select 1 from public.orders o where o.id = order_id and (o.owner_id = auth.uid() or o.is_shared)));

-- снять/поставить отметку «Общий» может любой из двоих (даже если заказ создал друг)
create or replace function public.set_order_shared(p_id uuid, p_shared boolean)
returns void language sql security definer set search_path = public as $$
  update public.orders set is_shared = p_shared, updated_at = now()
  where id = p_id and auth.uid() is not null and (owner_id = auth.uid() or is_shared)
$$;
revoke all on function public.set_order_shared(uuid, boolean) from public, anon;
grant execute on function public.set_order_shared(uuid, boolean) to authenticated;

-- ---------- Статистика ----------
-- Возвращает только суммы (без деталей чужих заказов), поэтому видно,
-- сколько м² сделал друг, но не его личные заказы.
create or replace function public.stats(p_from date, p_to date)
returns table (
  owner_id uuid, display_name text, is_shared boolean, is_handmade boolean,
  area numeric, money numeric, priced_area numeric, layouts_count bigint, orders_count bigint
)
language sql stable security definer set search_path = public as $$
  select
    case when o.is_shared then null else o.owner_id end,
    case when o.is_shared then null else p.display_name end,
    o.is_shared, l.is_handmade,
    sum(l.area),
    sum(l.area * case when l.is_handmade then o.price_handmade else o.price_fresco end),
    sum(case when (case when l.is_handmade then o.price_handmade else o.price_fresco end) is not null then l.area else 0 end),
    count(*), count(distinct o.id)
  from public.layouts l
  join public.orders o on o.id = l.order_id
  join public.profiles p on p.id = o.owner_id
  where auth.uid() is not null and o.work_date between p_from and p_to
  group by 1, 2, 3, 4
$$;
revoke all on function public.stats(date, date) from public, anon;
grant execute on function public.stats(date, date) to authenticated;

-- ---------- Хранилище фото ----------
insert into storage.buckets (id, name, public) values ('photos', 'photos', false)
on conflict (id) do nothing;

drop policy if exists "photos read"   on storage.objects;
drop policy if exists "photos insert" on storage.objects;
drop policy if exists "photos delete" on storage.objects;
create policy "photos read"   on storage.objects for select to authenticated using (bucket_id = 'photos');
create policy "photos insert" on storage.objects for insert to authenticated with check (bucket_id = 'photos');
create policy "photos delete" on storage.objects for delete to authenticated using (bucket_id = 'photos');

-- ---------- Печать фресок (из скрина таблицы Excel) — v1.5 ----------
alter table public.settings add column if not exists price_print numeric(12,2);  -- цена печати за 1 м², тенге

create table if not exists public.prints (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references auth.users on delete cascade,
  order_no text,
  client_name text,
  texture text,
  width numeric(6,3) not null check (width > 0 and width <= 30),    -- метры
  height numeric(6,3) not null check (height > 0 and height <= 30), -- метры
  area numeric(10,2) generated always as (round(width * height, 2)) stored,
  work_date date not null default current_date,
  note text,
  price numeric(12,2),            -- цена за 1 м² на момент добавления
  created_at timestamptz not null default now()
);
create index if not exists prints_owner_date on public.prints (owner_id, work_date);
alter table public.prints enable row level security;
drop policy if exists "prints select" on public.prints;
drop policy if exists "prints insert" on public.prints;
drop policy if exists "prints update" on public.prints;
drop policy if exists "prints delete" on public.prints;
create policy "prints select" on public.prints for select to authenticated using (owner_id = auth.uid());
create policy "prints insert" on public.prints for insert to authenticated with check (owner_id = auth.uid());
create policy "prints update" on public.prints for update to authenticated using (owner_id = auth.uid()) with check (owner_id = auth.uid());
create policy "prints delete" on public.prints for delete to authenticated using (owner_id = auth.uid());
grant select, insert, delete on public.prints to authenticated;
grant update (order_no, client_name, texture, width, height, work_date, note, price) on public.prints to authenticated;
revoke all on public.prints from anon;

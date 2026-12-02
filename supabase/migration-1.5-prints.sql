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

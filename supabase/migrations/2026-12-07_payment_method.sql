-- =====================================================================
--  Міграція: спосіб оплати надходження (налічка / безнал) і «куплено» на картці позиції.
--  Для вже встановленої бази. Виконати один раз: Supabase → SQL Editor → New query →
--  вставити → Run. Повторний запуск безпечний (усе з if exists / create or replace).
--  Те саме внесено в supabase/schema.sql для свіжої установки.
--
--  Що змінюється:
--    operations.payment_method  — 'cash' / 'card' для надходження; null для старих записів
--                                 і для початкового залишку (їх «куплено» не рахує)
--    post_operation             — новий необов'язковий параметр p_payment_method
--                                 (стара 8-аргументна версія видаляється)
--    set_operation_payment      — нова RPC: змінити оплату вже проведеного надходження
--                                 (рухів і кількостей не чіпає)
--    stock                      — нові колонки purchased_cash, purchased_card
-- =====================================================================

-- спосіб оплати надходження: 'cash' (налічка), 'card' (безнал); null — початковий залишок і старі записи
alter table public.operations
  add column if not exists payment_method text;
alter table public.operations
  drop constraint if exists operations_payment_method_check;
alter table public.operations
  add constraint operations_payment_method_check
  check (payment_method in ('cash', 'card') or payment_method is null);

-- ---------------------------------------------------------------------
--  Залишки і «куплено»: нові колонки purchased_cash / purchased_card
-- ---------------------------------------------------------------------
drop view if exists public.stock;
create view public.stock with (security_invoker = true) as
select i.*,
       coalesce(sum(m.qty) filter (where o.cancelled_at is null), 0)::numeric as qty,
       coalesce(r.reserved, 0)::numeric as reserved,
       -- куплено: сума надходжень за весь час (не залишок); без скасованих, без початкового
       -- залишку (payment_method null) і без інвентаризації (type = 'adjust')
       coalesce(sum(m.qty) filter (where o.cancelled_at is null and o.type = 'in' and o.payment_method = 'cash'), 0)::numeric as purchased_cash,
       coalesce(sum(m.qty) filter (where o.cancelled_at is null and o.type = 'in' and o.payment_method = 'card'), 0)::numeric as purchased_card
from public.items i
left join public.movements    m on m.item_id = i.id
left join public.operations   o on o.id = m.operation_id
left join public.reserved_qty r on r.item_id = i.id
group by i.id, r.reserved;
revoke all on public.stock from anon;
grant select on public.stock to authenticated;

-- ---------------------------------------------------------------------
--  post_operation: стара сигнатура (8 аргументів) прибирається, інакше з'явилися б
--  дві функції з одним іменем і виклик без p_payment_method був би неоднозначним
-- ---------------------------------------------------------------------
drop function if exists public.post_operation(text, jsonb, text, text, uuid, numeric, uuid, uuid);

create or replace function public.post_operation(
  p_type          text,
  p_lines         jsonb,
  p_comment       text default '',
  p_counterparty  text default '',
  p_kit_id        uuid default null,
  p_kit_qty       numeric default null,
  p_order_id      uuid default null,
  p_op_id         uuid default null,
  p_payment_method text default null
) returns uuid
language plpgsql
set search_path = public
as $$
declare
  v_op    uuid;
  v_lines jsonb;
  r       record;
  v_have  numeric;
  v_delta numeric;
  v_name  text;
  v_del   timestamptz;
  v_min   numeric;
  v_unit  text;
  v_n     int := 0;
  v_low   text := '';
  v_set   public.app_settings%rowtype;
begin
  perform public.require('ops.edit');
  if p_type not in ('in', 'out', 'adjust', 'kit_out') then
    raise exception 'Невідомий тип операції: %', p_type;
  end if;
  if p_payment_method is not null and p_payment_method not in ('cash', 'card') then
    raise exception 'Невідомий спосіб оплати: %', p_payment_method;
  end if;
  if p_payment_method is not null and p_type <> 'in' then
    raise exception 'Спосіб оплати вказується лише для надходження';
  end if;
  if p_op_id is not null then
    select id into v_op from public.operations where id = p_op_id;
    if v_op is not null then
      return v_op;   -- уже проведено (повтор з офлайн-черги)
    end if;
  end if;
  if p_order_id is not null and not exists (select 1 from public.orders
                                              where id = p_order_id and deleted_at is null and public.can_see_order(department_id)) then
    raise exception 'Замовлення не знайдено (можливо, воно в кошику)';
  end if;

  if p_type = 'kit_out' then
    if p_kit_id is null or p_kit_qty is null or p_kit_qty <= 0 then
      raise exception 'Вкажіть комплект і кількість';
    end if;
    select coalesce(jsonb_agg(jsonb_build_object('item_id', kc.item_id, 'qty', kc.qty * p_kit_qty)), '[]'::jsonb)
      into v_lines
      from public.kit_components kc where kc.kit_id = p_kit_id;
    if jsonb_array_length(v_lines) = 0 then
      raise exception 'Комплект порожній';
    end if;
  else
    v_lines := coalesce(p_lines, '[]'::jsonb);
  end if;

  if jsonb_typeof(v_lines) <> 'array' or jsonb_array_length(v_lines) = 0 then
    raise exception 'Додайте хоча б одну позицію';
  end if;

  -- блокуємо задіяні позиції, щоб два одночасні видатки не пішли в мінус
  perform 1 from public.items
   where id in (select (e->>'item_id')::uuid from jsonb_array_elements(v_lines) e)
   order by id for update;

  insert into public.operations (id, type, comment, counterparty, kit_id, kit_qty, order_id, payment_method)
  values (coalesce(p_op_id, gen_random_uuid()), p_type, coalesce(p_comment, ''), coalesce(p_counterparty, ''),
          case when p_type = 'kit_out' then p_kit_id end,
          case when p_type = 'kit_out' then p_kit_qty end,
          p_order_id, p_payment_method)
  returning id into v_op;

  -- однакові позиції в документі зводимо в один рядок
  for r in
    select (e->>'item_id')::uuid as item_id, sum((e->>'qty')::numeric) as qty
      from jsonb_array_elements(v_lines) e
     group by 1
  loop
    select name, deleted_at, min_qty, unit into v_name, v_del, v_min, v_unit from public.items where id = r.item_id;
    if v_name is null then
      raise exception 'Позицію не знайдено';
    end if;
    if v_del is not null then
      raise exception 'Позиція «%» у кошику — спершу відновіть її', v_name;
    end if;
    if r.qty is null or (p_type <> 'adjust' and r.qty <= 0) or (p_type = 'adjust' and r.qty < 0) then
      raise exception 'Неправильна кількість для «%»', v_name;
    end if;

    v_have := public.item_qty(r.item_id);
    v_delta := case p_type
                 when 'in'     then r.qty
                 when 'adjust' then r.qty - v_have
                 else -r.qty
               end;

    if v_have + v_delta < 0 then
      raise exception 'Недостатньо «%»: є %, потрібно %', v_name, trim_scale(v_have), trim_scale(r.qty);
    end if;

    if v_delta <> 0 then
      insert into public.movements (operation_id, item_id, qty) values (v_op, r.item_id, v_delta);
      v_n := v_n + 1;
    end if;
    -- саме цією операцією позиція опустилася нижче мінімуму
    if v_delta < 0 and v_min > 0 and v_have >= v_min and v_have + v_delta < v_min then
      v_low := v_low || format(E'\n«%s» — є %s з мін. %s %s', public.tg_esc(v_name),
                               trim_scale(v_have + v_delta), trim_scale(v_min), public.tg_esc(v_unit));
    end if;
  end loop;

  -- інвентаризація без розбіжностей теж фіксується (як факт перерахунку),
  -- а порожній прихід/видаток — ні
  if v_n = 0 and p_type <> 'adjust' then
    raise exception 'Немає що проводити';
  end if;

  if v_low <> '' then
    select * into v_set from public.app_settings where id = 1;
    if v_set.tg_low then
      perform public.tg_send(v_set.tg_chat, '⚠️ <b>Мало на складі</b>' || v_low);
    end if;
  end if;

  return v_op;
end $$;

-- ---------------------------------------------------------------------
--  Зміна оплати вже проведеного надходження (налічка / безнал). Кількості не чіпає:
--  рухів не створює, лише operations.payment_method. Для старих записів (null) — «не вказано».
-- ---------------------------------------------------------------------
create or replace function public.set_operation_payment(p_operation_id uuid, p_payment_method text)
returns void
language plpgsql
set search_path = public
as $$
declare
  v_type text;
  v_del  timestamptz;
begin
  perform public.require('ops.edit');
  if p_payment_method is not null and p_payment_method not in ('cash', 'card') then
    raise exception 'Невідомий спосіб оплати: %', p_payment_method;
  end if;
  select type, cancelled_at into v_type, v_del from public.operations where id = p_operation_id for update;
  if not found then
    raise exception 'Операцію не знайдено';
  end if;
  if v_del is not null then
    raise exception 'Операцію видалено — спершу відновіть її';
  end if;
  if v_type <> 'in' then
    raise exception 'Спосіб оплати має лише надходження';
  end if;
  update public.operations set payment_method = p_payment_method where id = p_operation_id;
end $$;

-- права — як у schema.sql (функції працюють від імені власника і самі перевіряють auth.uid())
alter function public.post_operation(text, jsonb, text, text, uuid, numeric, uuid, uuid, text) security definer;
revoke execute on function public.post_operation(text, jsonb, text, text, uuid, numeric, uuid, uuid, text) from public, anon;
grant  execute on function public.post_operation(text, jsonb, text, text, uuid, numeric, uuid, uuid, text) to authenticated;
alter function public.set_operation_payment(uuid, text) security definer;
revoke execute on function public.set_operation_payment(uuid, text) from public, anon;
grant  execute on function public.set_operation_payment(uuid, text) to authenticated;

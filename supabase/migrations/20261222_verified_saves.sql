-- =====================================================================
-- Stock Game · Guardado verificado + control de versiones + corrección de ANT
-- Ejecutar UNA vez en Supabase > SQL Editor (es idempotente).
-- Requiere 20261107_secure_games.sql y 20261108_daily_history_orders.sql.
-- Publicar ANTES la versión nueva de la app: la antigua no envía los datos
-- que esta validación necesita y no podría guardar operaciones.
--
--  * sg_save_game ya no se fía del saldo que manda la app: reproduce las
--    operaciones y rechaza lo que no cuadre (error INVALID_TRADES).
--  * Si la partida cambió en otro dispositivo, responde CONFLICT en vez de
--    pisar lo guardado (la app vuelve a aplicar sus cambios encima).
--  * started_at: inicio de la partida actual (creación o último reinicio).
--  * audit: resultado de comparar los precios de las operaciones con los reales
--    (lo escribe la tarea diaria; la base de datos no conoce los precios).
-- =====================================================================

alter table public.games add column if not exists started_at bigint;
alter table public.games add column if not exists audit jsonb;
update public.games set started_at = created_at where started_at is null;

-- 1. Validación ---------------------------------------------------------
-- Devuelve 'OK', 'RESET' (cartera reiniciada) o 'INVALID: <motivo>'.
create or replace function public._sg_check_state(p_old public.games, p_new jsonb, p_now bigint) returns text
language plpgsql stable set search_path = public as $$
declare
  c_window constant bigint := 15 * 60 * 1000;  -- margen de reloj y de reintentos de guardado
  v_pos jsonb := '{}'::jsonb;                  -- posiciones reproducidas: id -> {s, i, e, ty, sy}
  v_trades jsonb := p_new -> 'trade_history';
  v_orders jsonb := coalesce(p_new -> 'pending_orders', '[]'::jsonb);
  v_old_orders jsonb := coalesce(p_old.pending_orders, '[]'::jsonb);
  v_cash double precision := (p_new ->> 'cash_available')::double precision;
  v_expected double precision;
  v_n integer := jsonb_array_length(v_trades);
  v_has_split boolean := false;
  t jsonb; o jsonb; o2 jsonb; p jsonb; q jsonb;
  v_id text; v_pid text; v_action text; v_ts bigint;
  v_s double precision; v_i double precision; v_px double precision; v_fx double precision;
  v_pnl double precision; v_f double precision; v_calc double precision;
begin
  if v_cash is null or v_cash < -0.005 then return 'INVALID: saldo negativo'; end if;

  -- Reinicio: había operaciones y ya no hay nada
  if v_n = 0 and jsonb_array_length(coalesce(p_old.trade_history::jsonb, '[]'::jsonb)) > 0 then
    if jsonb_array_length(p_new -> 'positions') = 0 and jsonb_array_length(v_orders) = 0
       and abs(v_cash - p_old.initial_cash) < 0.005 then
      return 'RESET';
    end if;
    return 'INVALID: historial borrado';
  end if;

  -- El historial guardado no se puede cambiar ni borrar
  if exists (
    select e from jsonb_array_elements(coalesce(p_old.trade_history::jsonb, '[]'::jsonb)) e
    except
    select e from jsonb_array_elements(v_trades) e
  ) then return 'INVALID: historial modificado'; end if;
  if (select count(*) <> count(distinct e ->> 'id') from jsonb_array_elements(v_trades) e) then
    return 'INVALID: operaciones repetidas';
  end if;

  select coalesce(jsonb_object_agg(e ->> 'id', jsonb_build_object(
           's', e -> 'shares', 'i', e -> 'investedAmount', 'e', e -> 'entryPrice', 'ty', e -> 'type', 'sy', e -> 'symbol')), '{}'::jsonb)
    into v_pos from jsonb_array_elements(coalesce(p_old.positions::jsonb, '[]'::jsonb)) e;

  -- Reproducir las operaciones nuevas en orden
  for t in
    select e from jsonb_array_elements(v_trades) e
     where e ->> 'id' not in (select a ->> 'id' from jsonb_array_elements(coalesce(p_old.trade_history::jsonb, '[]'::jsonb)) a)
     order by (e ->> 'timestamp')::numeric,
              case when e ->> 'action' = 'DIVIDEND' then 0 when e ->> 'action' = 'SPLIT' then 1 when e ->> 'action' like 'OPEN%' then 2 else 3 end
  loop
    v_id := t ->> 'id'; v_pid := t ->> 'positionId'; v_action := t ->> 'action';
    v_ts := (t ->> 'timestamp')::numeric::bigint;
    v_s := (t ->> 'shares')::double precision;
    v_i := coalesce((t ->> 'investedAmount')::double precision, 0);
    v_fx := (t ->> 'fx')::double precision;
    v_pnl := (t ->> 'realizedPnL')::double precision;
    if v_pid is null or v_ts is null or v_ts > p_now + c_window then return 'INVALID: operación incompleta ' || coalesce(v_id, '?'); end if;
    if coalesce(t ->> 'currency', 'USD') = 'USD' and v_action <> 'SPLIT' and v_fx is distinct from 1 then return 'INVALID: tipo de cambio ' || v_id; end if;
    p := v_pos -> v_pid;

    if v_action in ('OPEN_LONG', 'OPEN_SHORT', 'CLOSE_LONG', 'CLOSE_SHORT') then
      if (t ->> 'type') <> split_part(v_action, '_', 2) then return 'INVALID: tipo ' || v_id; end if;
      -- Con fecha pasada sólo valen las órdenes que ya estaban guardadas y los cortos arruinados
      if v_ts < p_now - c_window then
        select e into o from jsonb_array_elements(v_old_orders) e where 'trade_' || (e ->> 'id') = v_id;
        if found then
          if v_ts < (o ->> 'createdAt')::numeric or (o ->> 'symbol') <> (t ->> 'symbol') then return 'INVALID: orden ' || v_id; end if;
        elsif not (v_id = 'liq_' || v_pid and v_pnl <= -v_i + 0.01) then
          return 'INVALID: operación con fecha pasada ' || v_id;
        end if;
      end if;
    end if;

    if v_action like 'OPEN%' then
      v_px := (t ->> 'entryPrice')::double precision;
      if p is not null then return 'INVALID: posición repetida ' || v_id; end if;
      if not (coalesce(v_i, 0) > 0 and coalesce(v_s, 0) > 0 and coalesce(v_px, 0) > 0 and coalesce(v_fx, 0) > 0) then return 'INVALID: importes ' || v_id; end if;
      if abs(v_s * v_px * v_fx - v_i) > 0.01 + v_i * 1e-6 then return 'INVALID: acciones ' || v_id; end if;
      v_pos := v_pos || jsonb_build_object(v_pid, jsonb_build_object('s', v_s, 'i', v_i, 'e', v_px, 'ty', t -> 'type', 'sy', t -> 'symbol'));

    elsif v_action like 'CLOSE%' then
      v_px := (t ->> 'exitPrice')::double precision;
      if p is null or p -> 'ty' <> t -> 'type' or p -> 'sy' <> t -> 'symbol' then return 'INVALID: posición ' || v_id; end if;
      v_f := v_s / (p ->> 's')::double precision;
      if not (v_f > 0 and v_f <= 1.000001 and coalesce(v_px, 0) > 0 and coalesce(v_fx, 0) > 0) then return 'INVALID: cierre ' || v_id; end if;
      if abs(v_i - (p ->> 'i')::double precision * v_f) > 0.01 then return 'INVALID: invertido ' || v_id; end if;
      v_calc := v_s * v_px * v_fx - v_i;
      if v_action = 'CLOSE_SHORT' then v_calc := -v_calc; end if;
      v_calc := greatest(v_calc, -v_i);
      if v_pnl is null or abs(v_pnl - v_calc) > 0.01 + abs(v_calc) * 1e-6 then return 'INVALID: resultado ' || v_id; end if;
      if v_f > 0.9985 then
        v_pos := v_pos - v_pid;
      else
        v_pos := v_pos || jsonb_build_object(v_pid, p || jsonb_build_object(
          's', (p ->> 's')::double precision * (1 - v_f), 'i', (p ->> 'i')::double precision * (1 - v_f)));
      end if;

    elsif v_action = 'DIVIDEND' then
      if p is null or p -> 'sy' <> t -> 'symbol' or p -> 'ty' <> t -> 'type' then return 'INVALID: dividendo ' || v_id; end if;
      v_calc := v_s * (t ->> 'entryPrice')::double precision * v_fx;
      if v_id <> 'div_' || v_pid || '_' || v_ts or v_pnl is null
         or v_s > (p ->> 's')::double precision * 1.000001
         or (t ->> 'type' = 'LONG' and (v_pnl < 0 or abs(v_pnl - v_calc) > 0.01 + v_calc * 1e-6))
         or (t ->> 'type' = 'SHORT' and v_pnl > 0) then
        return 'INVALID: dividendo ' || v_id;
      end if;

    elsif v_action = 'SPLIT' then
      v_f := (t ->> 'ratio')::double precision;
      if p is null or not (coalesce(v_f, 0) > 0) or v_id <> 'split_' || v_pid || '_' || v_ts then return 'INVALID: split ' || v_id; end if;
      v_has_split := true;
      v_pos := v_pos || jsonb_build_object(v_pid, p || jsonb_build_object(
        's', (p ->> 's')::double precision * v_f, 'e', (p ->> 'e')::double precision / v_f));
    else
      return 'INVALID: acción ' || coalesce(v_id, '?');
    end if;
  end loop;

  -- Las posiciones tienen que ser las que resultan de las operaciones
  if (select count(*) from jsonb_object_keys(v_pos)) <> jsonb_array_length(p_new -> 'positions') then return 'INVALID: número de posiciones'; end if;
  for q in select e from jsonb_array_elements(p_new -> 'positions') e loop
    p := v_pos -> (q ->> 'id');
    if p is null or p -> 'sy' <> q -> 'symbol' or p -> 'ty' <> q -> 'type'
       or abs((p ->> 's')::double precision - (q ->> 'shares')::double precision) > (p ->> 's')::double precision * 1e-6
       or abs((p ->> 'i')::double precision - (q ->> 'investedAmount')::double precision) > 0.01
       or abs((p ->> 'e')::double precision - (q ->> 'entryPrice')::double precision) > (p ->> 'e')::double precision * 1e-6 then
      return 'INVALID: posición ' || coalesce(q ->> 'id', '?');
    end if;
    v_pos := v_pos - (q ->> 'id');
  end loop;

  -- Órdenes pendientes: las guardadas no se cambian y las nuevas no pueden tener fecha pasada
  if (select count(*) <> count(distinct e ->> 'id') from jsonb_array_elements(v_orders) e) then return 'INVALID: órdenes repetidas'; end if;
  for o in select e from jsonb_array_elements(v_orders) e loop
    v_id := o ->> 'id';
    if (o ->> 'kind') = 'OPEN' and not (coalesce((o ->> 'amount')::double precision, 0) > 0) then return 'INVALID: orden ' || v_id; end if;
    if exists (select 1 from jsonb_array_elements(v_trades) e where e ->> 'id' = 'trade_' || v_id) then return 'INVALID: orden ya ejecutada ' || v_id; end if;
    select e into o2 from jsonb_array_elements(v_old_orders) e where e ->> 'id' = v_id;
    if found then
      if (o2 - 'trigger' - 'adjustedThrough') <> (o - 'trigger' - 'adjustedThrough')
         or (o2 -> 'trigger' is distinct from o -> 'trigger' and o -> 'adjustedThrough' is not distinct from o2 -> 'adjustedThrough') then
        return 'INVALID: orden modificada ' || v_id;
      end if;
    elsif (o ->> 'createdAt')::numeric not between p_now - c_window and p_now + c_window then
      return 'INVALID: orden con fecha pasada ' || v_id;
    end if;
  end loop;

  -- El efectivo tiene que salir de las operaciones (cada una redondea a céntimos)
  select p_old.initial_cash::double precision + coalesce(sum(
           case when e ->> 'action' like 'OPEN%' then -(e ->> 'investedAmount')::double precision
                when e ->> 'action' like 'CLOSE%' then (e ->> 'investedAmount')::double precision + coalesce((e ->> 'realizedPnL')::double precision, 0)
                when e ->> 'action' = 'DIVIDEND' then coalesce((e ->> 'realizedPnL')::double precision, 0)
                else 0 end), 0)
    into v_expected from jsonb_array_elements(v_trades) e;
  select v_expected - coalesce(sum((e ->> 'amount')::double precision), 0)
    into v_expected from jsonb_array_elements(v_orders) e where e ->> 'kind' = 'OPEN';
  if abs(v_expected - v_cash) > 0.03 + 0.01 * v_n then return 'INVALID: saldo'; end if;

  return 'OK';
exception when others then
  return 'INVALID: formato';
end $$;

revoke all on function public._sg_check_state(public.games, jsonb, bigint) from public, anon, authenticated;

-- 2. Guardar --------------------------------------------------------------
create or replace function public.sg_save_game(p_id text, p_token text, p_state jsonb)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare
  v_now bigint;
  v_auth text := public._sg_can_write(p_id, p_token);
  v_old public.games%rowtype;
  v_check text;
  v_net numeric;
  v_invested numeric;
begin
  if v_auth <> 'OK' then return jsonb_build_object('ok', false, 'error', v_auth); end if;

  if jsonb_typeof(p_state) <> 'object'
     or jsonb_typeof(p_state -> 'positions') is distinct from 'array'
     or jsonb_typeof(p_state -> 'trade_history') is distinct from 'array'
     or jsonb_typeof(coalesce(p_state -> 'watchlist', '[]'::jsonb)) <> 'array'
     or jsonb_typeof(coalesce(p_state -> 'equity_history', '[]'::jsonb)) <> 'array'
     or jsonb_typeof(coalesce(p_state -> 'pending_orders', '[]'::jsonb)) <> 'array' then
    return jsonb_build_object('ok', false, 'error', 'INVALID_STATE');
  end if;

  if jsonb_array_length(p_state -> 'positions') > 500
     or jsonb_array_length(p_state -> 'trade_history') > 10000
     or jsonb_array_length(coalesce(p_state -> 'watchlist', '[]'::jsonb)) > 300
     or jsonb_array_length(coalesce(p_state -> 'equity_history', '[]'::jsonb)) > 3000
     or jsonb_array_length(coalesce(p_state -> 'pending_orders', '[]'::jsonb)) > 50 then
    return jsonb_build_object('ok', false, 'error', 'TOO_LARGE');
  end if;

  select * into v_old from public.games where id = p_id for update;
  if not found then return jsonb_build_object('ok', false, 'error', 'NOT_FOUND'); end if;

  -- Otro dispositivo (o la tarea diaria) guardó después de que éste cargara la partida
  if p_state ? 'base_updated_at' and (p_state ->> 'base_updated_at')::numeric::bigint <> v_old.updated_at then
    return jsonb_build_object('ok', false, 'error', 'CONFLICT', 'updated_at', v_old.updated_at);
  end if;

  -- La versión cambia siempre, aunque dos guardados caigan en el mismo milisegundo
  v_now := greatest(public._sg_now_ms(), v_old.updated_at + 1);
  v_check := public._sg_check_state(v_old, p_state, public._sg_now_ms());
  if v_check not in ('OK', 'RESET') then
    return jsonb_build_object('ok', false, 'error', 'INVALID_TRADES', 'detail', v_check);
  end if;

  select coalesce(sum((e ->> 'investedAmount')::numeric), 0) into v_invested from jsonb_array_elements(p_state -> 'positions') e;
  -- Orientativo: el ranking se calcula con precios reales, no con este valor
  v_net := greatest(0, coalesce((p_state ->> 'total_net_worth')::numeric, v_old.total_net_worth));

  update public.games set
    name              = coalesce(nullif(left(btrim(p_state ->> 'name'), 40), ''), name),
    cash_available    = (p_state ->> 'cash_available')::numeric,
    cash_invested     = round(v_invested, 2),
    total_net_worth   = v_net,
    total_pnl         = v_net - initial_cash,
    total_pnl_percent = case when initial_cash > 0 then round((v_net - initial_cash::numeric) / initial_cash::numeric * 100, 4) else 0 end,
    positions_count   = jsonb_array_length(p_state -> 'positions'),
    positions         = p_state -> 'positions',
    trade_history     = p_state -> 'trade_history',
    watchlist         = coalesce(p_state -> 'watchlist', watchlist),
    equity_history    = coalesce(p_state -> 'equity_history', equity_history),
    pending_orders    = coalesce(p_state -> 'pending_orders', pending_orders),
    started_at        = case when v_check = 'RESET' then v_now else coalesce(started_at, created_at) end,
    daily_history     = case when v_check = 'RESET' then '[]'::jsonb else daily_history end,
    audit             = case when v_check = 'RESET' then null else audit end,
    updated_at        = v_now
  where id = p_id;

  return jsonb_build_object('ok', true, 'updated_at', v_now)
      || case when v_check = 'RESET' then jsonb_build_object('started_at', v_now) else '{}'::jsonb end;
end $$;

revoke all on function public.sg_save_game(text, text, jsonb) from public;
grant execute on function public.sg_save_game(text, text, jsonb) to anon, authenticated;

-- 3. Corregir la compra de ANT de la partida "Manuee" (M29PSL) -------------------
-- Se compró a 83 $ (precio de colocación) antes de que empezara a cotizar. El primer precio
-- negociado fue 111,50 $, el 19 nov 2026 a las 16:45 UTC. Mismos 2.000 $ invertidos.
do $$
declare
  c_open  constant text := 'trade_1795102937442_61en93';
  c_close constant text := 'trade_ord_1797894521883_rl8huh';
  c_time  constant bigint := 1795106700000;
  c_delta constant numeric := 883.93;
begin
  if exists (
    select 1 from public.games g, jsonb_array_elements(g.trade_history::jsonb) e
     where g.id = 'M29PSL' and e ->> 'id' = c_open and (e ->> 'entryPrice')::numeric = 83
  ) then
    update public.games g set
      trade_history = (
        select jsonb_agg(case e ->> 'id'
          when c_open  then e || '{"entryPrice": 111.5, "shares": 17.937219730941703, "timestamp": 1795106700000}'::jsonb
          when c_close then e || '{"entryPrice": 111.5, "shares": 17.937219730941703, "realizedPnL": 574.2600787380887, "realizedPnLPercent": 28.713003936904435}'::jsonb
          else e end order by n)
        from jsonb_array_elements(g.trade_history::jsonb) with ordinality as x(e, n)),
      cash_available    = g.cash_available - c_delta,
      total_net_worth   = g.total_net_worth - c_delta,
      total_pnl         = g.total_pnl - c_delta,
      total_pnl_percent = round((g.total_pnl::numeric - c_delta) / g.initial_cash::numeric * 100, 4),
      -- Los puntos guardados desde entonces estaban inflados; los días se recalculan solos
      equity_history = coalesce((
        select jsonb_agg(e order by (e ->> 't')::numeric) from jsonb_array_elements(g.equity_history) e where (e ->> 't')::numeric < c_time), '[]'::jsonb),
      daily_history = coalesce((
        select jsonb_agg(e order by (e ->> 't')::numeric) from jsonb_array_elements(g.daily_history) e where (e ->> 't')::numeric < c_time), '[]'::jsonb),
      updated_at = greatest(public._sg_now_ms(), g.updated_at + 1)
    where g.id = 'M29PSL';
  end if;
end $$;

notify pgrst, 'reload schema';

// The journal is part of the persistent Redis ledger. Compatibility keys and
// period totals can be rebuilt from it without consulting delayed usage reports.
export const BUDGET_LEDGER_LUA = `
local function budget_amount(value)
  return tonumber(string.format('%.9f', value))
end

local function budget_prepare(keys, reservation_id, day, persisted_day, persisted_month)
  local expected = {'string', 'string', 'string', 'string', 'hash', 'string'}
  for i, key in ipairs(keys) do
    local kind = redis.call('TYPE', key).ok
    if kind ~= 'none' and kind ~= expected[i] then return nil, 'budget_ledger_inconsistent' end
  end
  if keys[6] and redis.call('EXISTS', keys[6]) == 1 then return nil, 'budget_recovery_required' end
  local encoded = redis.call('HGET', keys[5], 'r:' .. reservation_id)
  local record = nil
  if encoded then
    local ok, decoded = pcall(cjson.decode, encoded)
    if not ok or type(decoded) ~= 'table' or type(decoded.day) ~= 'string' or not tonumber(decoded.amount)
      or tonumber(decoded.amount) < 0 or (decoded.status ~= 'reserved' and decoded.status ~= 'settled') then
      return nil, 'budget_ledger_inconsistent'
    end
    decoded.amount = tonumber(decoded.amount)
    record = decoded
    if record.day ~= day then return nil, 'budget_period_mismatch' end
  end
  local legacy = redis.call('GET', keys[3])
  local adopted = false
  if not record and legacy then
    local original_day = redis.call('GET', keys[4])
    if original_day ~= day or not tonumber(legacy) or tonumber(legacy) < 0 then return nil, 'budget_ledger_inconsistent' end
    record = {day=day, amount=tonumber(legacy), status='reserved'}
    adopted = true
  end
  local month = string.sub(day, 1, 7)
  local bases = {redis.call('HGET', keys[5], 'd:' .. day), redis.call('HGET', keys[5], 'm:' .. month)}
  local totals = {redis.call('GET', keys[1]), redis.call('GET', keys[2])}
  local persisted = {persisted_day, persisted_month}
  local tracked = {0, 0}
  if not bases[1] or not bases[2] or not totals[1] or not totals[2] then
    local rows = redis.call('HGETALL', keys[5])
    for i=1,#rows,2 do
      if string.sub(rows[i], 1, 2) == 'r:' then
        local ok, item = pcall(cjson.decode, rows[i+1])
        if not ok or type(item) ~= 'table' or type(item.day) ~= 'string' or not tonumber(item.amount) or tonumber(item.amount) < 0 then return nil, 'budget_ledger_inconsistent' end
        if item.day == day then tracked[1] = tracked[1] + tonumber(item.amount) end
        if string.sub(item.day, 1, 7) == month then tracked[2] = tracked[2] + tonumber(item.amount) end
      end
    end
  end
  for i=1,2 do
    if totals[i] and not tonumber(totals[i]) then return nil, 'budget_ledger_inconsistent' end
    if bases[i] then
      bases[i] = tonumber(bases[i])
      if not bases[i] then return nil, 'budget_ledger_inconsistent' end
      if adopted then bases[i] = bases[i] - record.amount end
    else
      local source = totals[i] or persisted[i]
      if source == '' or not source then return nil, 'budget_needs_initialization' end
      bases[i] = tonumber(source)
      if not bases[i] then return nil, 'budget_ledger_inconsistent' end
      bases[i] = bases[i] - tracked[i] - (adopted and record.amount or 0)
    end
    if bases[i] < -0.000000001 then return nil, 'budget_ledger_inconsistent' end
    bases[i] = math.max(bases[i], 0)
    if totals[i] then totals[i] = tonumber(totals[i])
    else totals[i] = bases[i] + tracked[i] + (adopted and record.amount or 0) end
  end
  return {keys=keys, id=reservation_id, day=day, month=month, record=record, bases=bases, daily=totals[1], monthly=totals[2]}, nil
end

local function budget_commit(state, record)
  local encoded = cjson.encode({day=record.day, amount=string.format('%.9f', record.amount), status=record.status})
  redis.call('HSET', state.keys[5], 'd:' .. state.day, string.format('%.9f', state.bases[1]), 'm:' .. state.month, string.format('%.9f', state.bases[2]), 'r:' .. state.id, encoded)
  redis.call('SET', state.keys[1], string.format('%.9f', state.daily))
  redis.call('SET', state.keys[2], string.format('%.9f', state.monthly))
  redis.call('SET', state.keys[4], state.day)
  if record.status == 'reserved' then redis.call('SET', state.keys[3], string.format('%.9f', record.amount))
  else redis.call('DEL', state.keys[3]) end
end
`;

export const RESERVE_BUDGET_LUA = BUDGET_LEDGER_LUA + `
local state, err = budget_prepare(KEYS, ARGV[1], ARGV[2], ARGV[6], ARGV[7])
if err then return err end
if state.record then
  if state.record.status ~= 'reserved' then return 'budget_already_settled' end
  budget_commit(state, state.record)
  return 'reserved'
end
local estimate = tonumber(ARGV[3])
if tonumber(ARGV[4]) > 0 and budget_amount(state.daily + estimate) > tonumber(ARGV[4]) then return 'daily_budget_exceeded' end
if tonumber(ARGV[5]) > 0 and budget_amount(state.monthly + estimate) > tonumber(ARGV[5]) then return 'monthly_budget_exceeded' end
state.daily = budget_amount(state.daily + estimate)
state.monthly = budget_amount(state.monthly + estimate)
budget_commit(state, {day=state.day, amount=estimate, status='reserved'})
return 'reserved'
`;

export const FINISH_BUDGET_LUA = BUDGET_LEDGER_LUA + `
local state, err = budget_prepare(KEYS, ARGV[1], ARGV[2], '', '')
if err then return err end
if not state.record then return 'budget_reservation_missing' end
if state.record.status == 'settled' then return 'settled' end
local actual = tonumber(ARGV[3])
state.daily = budget_amount(state.daily - state.record.amount + actual)
state.monthly = budget_amount(state.monthly - state.record.amount + actual)
budget_commit(state, {day=state.day, amount=actual, status='settled'})
return 'settled'
`;

export const RESIZE_BUDGET_LUA = BUDGET_LEDGER_LUA + `
local state, err = budget_prepare(KEYS, ARGV[1], ARGV[2], '', '')
if err then return err end
if not state.record then return 'budget_reservation_missing' end
if state.record.status ~= 'reserved' then return 'budget_already_settled' end
local target = tonumber(ARGV[3])
local delta = budget_amount(target - state.record.amount)
if delta > 0 and tonumber(ARGV[4]) > 0 and budget_amount(state.daily + delta) > tonumber(ARGV[4]) then return 'daily_budget_exceeded' end
if delta > 0 and tonumber(ARGV[5]) > 0 and budget_amount(state.monthly + delta) > tonumber(ARGV[5]) then return 'monthly_budget_exceeded' end
state.daily = budget_amount(state.daily + delta)
state.monthly = budget_amount(state.monthly + delta)
budget_commit(state, {day=state.day, amount=target, status='reserved'})
return 'reserved'
`;

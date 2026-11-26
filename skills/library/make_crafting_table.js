// get logs if needed, craft planks from them, then craft a crafting_table
// written by llama3.2:3b on local-fallback, 2026-11-21T16:59:51.232Z
async function main(act, state, log) {
  let s = await state();
  const logs = () => Object.entries(s.inventory).filter(([k]) => k.endsWith('_log')).reduce((a, [, n]) => a + n, 0);
  if (logs() < 2) {
    const r = await act('gather', { item: 'log', count: 4 });
    if (!r.ok) return { ok: false, note: 'no logs: ' + r.text };
  }
  s = await state();
  const log_ = Object.keys(s.inventory).find((k) => k.endsWith('_log'));
  const r = await act('craft', { item: log_.replace('_log', '_planks'), count: 4 });
  if (!r.ok) return { ok: false, note: r.text };
  s = await state();
  const planks = Object.keys(s.inventory).find((k) => k.endsWith('_planks'));
  if (planks === undefined) {
    return { ok: false, note: 'not enough planks' };
  }
  const r2 = await act('craft', { item: 'crafting_table', count: 1 });
  if (!r2.ok) return { ok: false, note: r2.text };
  s = await state();
  return { ok: Object.keys(s.inventory).includes('crafting_table'), note: 'made crafting table' };
}

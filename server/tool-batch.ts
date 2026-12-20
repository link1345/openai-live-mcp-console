export function parseToolArguments(raw: string): Record<string, unknown> | undefined {
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > 16 * 1024) return;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {
    // Invalid calls still count towards the session limit and get an error result.
  }
}

// Gua holds inputs per connection. Different controls can overlap, but the same
// control must not be released before the host has acknowledged its press.
type Order = string | undefined | null; // shared control, independent, or exclusive
export function inputOrder(server?: string, name?: string, args?: Record<string, unknown>): Order {
  if (!args) return;
  switch (name) {
    case 'key_down':
    case 'key_up':
    case 'press_physical_key':
      return JSON.stringify([server, 'key', args.code]);
    case 'press_game_input_action':
    case 'set_game_input_action':
    case 'release_game_input_action':
      return JSON.stringify([server, 'action', args.actionId]);
    case 'gamepad_button_down':
    case 'gamepad_button_up':
      return JSON.stringify([server, 'button', args.gamepadIndex ?? 0, args.button]);
    case 'set_gamepad_axis':
      return JSON.stringify([server, 'axis', args.gamepadIndex ?? 0, args.axis]);
    case 'pointer_move':
    case 'pointer_button_down':
    case 'pointer_button_up':
    case 'pointer_wheel':
      return JSON.stringify([server, 'pointer']);
    case 'release_all_game_inputs':
    case 'get_game_input_state':
    case 'reset_gamepad':
      return null;
  }
}

export function* parallelGroups<T extends { order: Order }>(batch: T[], limit: number) {
  let group: T[] = [];
  const controls = new Set<string>();
  for (const item of batch) {
    const { order } = item;
    if (group.length && (group.length >= limit || order === null || (order && controls.has(order)))) {
      yield group;
      group = [];
      controls.clear();
    }
    if (order === null) {
      yield [item];
      continue;
    }
    if (order) controls.add(order);
    group.push(item);
  }
  if (group.length) yield group;
}

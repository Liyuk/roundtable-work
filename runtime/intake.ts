/** Poll GitHub for admissible work — implemented in D6. */

export interface PollHook {
  polled?: { value: boolean };
}

export async function poll(hook: PollHook = {}): Promise<void> {
  if (hook.polled) hook.polled.value = true;
}
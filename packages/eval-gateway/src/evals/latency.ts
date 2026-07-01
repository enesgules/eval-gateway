export async function time<T>(
  fn: () => Promise<T>,
  now: () => number = Date.now,
): Promise<{ ms: number; value: T }> {
  const start = now();
  const value = await fn();
  return { ms: now() - start, value };
}

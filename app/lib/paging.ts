/** Keeps the first `limit` items and says whether the list was longer (the caller reads `limit + 1` rows). */
export function capList<T>(items: T[], limit: number): { items: T[]; more: boolean } {
  return { items: items.slice(0, limit), more: items.length > limit };
}

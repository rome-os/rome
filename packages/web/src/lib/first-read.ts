/**
 * Whether a query's first read is still on its way, so a placeholder can stand in
 * for its content. A failed read ends it for good: a later refetch sets a query
 * without data back to pending, which must not hide what the page shows by then.
 */
export function awaitsFirstRead(query: {
  isPending: boolean;
  failureCount: number;
  errorUpdateCount: number;
}): boolean {
  return query.isPending && query.failureCount === 0 && query.errorUpdateCount === 0;
}

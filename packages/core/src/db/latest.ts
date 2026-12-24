import { type SQL, sql } from "drizzle-orm";

/** The value of text `column` in the most recently updated row of a group that
 *  has one. The time is padded so that it sorts as text. */
export function latest(column: SQL): SQL {
  return sql`substr(max(printf('%012d', updated_at) || nullif(${column}, '')), 13)`;
}

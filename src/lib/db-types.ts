/** Anything with pg's `query` (Pool or PoolClient). */
export interface Queryable {
    query(text: string, params?: unknown[]): Promise<{ rows: any[]; rowCount?: number | null }>;
}

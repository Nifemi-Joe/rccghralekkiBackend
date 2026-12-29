// src/utils/backupColumns.ts
// SELECT list for backups that keeps dates and times exact.
// The pg driver turns DATE/TIMESTAMP values into JavaScript Dates in the
// server's time zone, and JSON then writes them in UTC — on a server at UTC+1
// a date of birth of 1 May came back as 30 April, and timestamps lost their
// microseconds. Selecting these columns as text keeps the stored value as is.
import { pool } from '@config/database';

const SECRET_COLUMN = /(password|secret|token|otp|recovery|pin_hash|api_key|_enc$)/i;
const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;
const TEXT_TYPES = /^(date|timestamp|time)/;

/** Comma-separated select list for a table (secrets removed), optionally with a table alias. */
export async function backupSelectList(table: string, alias?: string): Promise<{ columns: string[]; sql: string }> {
    const { rows } = await pool.query(
        `SELECT column_name, data_type FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`,
        [table]
    );
    const cols = rows.filter((r) => !SECRET_COLUMN.test(r.column_name));
    const prefix = alias ? `${alias}.` : '';
    const sql = cols
        .map((r) => (TEXT_TYPES.test(r.data_type)
            ? `${prefix}${quoteIdent(r.column_name)}::text AS ${quoteIdent(r.column_name)}`
            : `${prefix}${quoteIdent(r.column_name)}`))
        .join(', ');
    return { columns: cols.map((r) => r.column_name), sql };
}

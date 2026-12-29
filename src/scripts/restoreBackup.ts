// src/scripts/restoreBackup.ts
// Restore an encrypted ChurchOS backup into a database (ISO 27001 A.8.13).
//
//   TARGET_DATABASE_URL=postgres://… npm run backup:restore -- <platform.enc> <church1.enc> [church2.enc …] [--dry-run]
//
// Give the platform backup and the church backups together: the forum links
// them both ways (church posts → platform categories, platform reports → church
// users), so they are restored in ONE transaction and foreign keys are resolved
// across files. A single church can be restored on its own into a database that
// already holds the platform data.
//
// The target must already have the schema (load it with `node db-tool.js load schema.sql`
// and run the migrations). Restores refuse to write into the live DATABASE_URL, and
// refuse to overwrite a church that already exists in the target.
//
// After a restore:
//   • every user must reset their password — backups never contain password
//     hashes, MFA secrets or tokens (they are stripped when the backup is made);
//   • audit-log rows get a fresh hash chain in the target (the chain is
//     recomputed on insert), so verify_audit_chain() passes on the restored copy.
//
// Prints a row-count comparison against the backup's manifest and exits 1 on any mismatch.
import '../registerAliases';
import fs from 'fs';
import zlib from 'zlib';
import dotenv from 'dotenv';
import { Client } from 'pg';
import { decryptBuffer, keyFingerprint, sha256Hex } from '@utils/crypto';

dotenv.config();

const args = process.argv.slice(2);
const files = args.filter((a) => !a.startsWith('--'));
const dryRun = args.includes('--dry-run');
const target = process.env.TARGET_DATABASE_URL;

const fail = (msg: string): never => {
    console.error(`✗ ${msg}`);
    process.exit(1);
};

const quote = (s: string) => `"${s.replace(/"/g, '""')}"`;
/** Same rule BackupService uses to strip secrets from backups. */
const SECRET_COLUMN = /(password|secret|token|otp|recovery|pin_hash|api_key|_enc$)/i;

(async () => {
    if (!files.length || files.some((f) => !fs.existsSync(f))) fail('Usage: TARGET_DATABASE_URL=postgres://… npm run backup:restore -- <platform.enc> <church.enc> […] [--dry-run]');
    if (!target) fail('Set TARGET_DATABASE_URL to the database to restore into.');
    if (process.env.DATABASE_URL && target === process.env.DATABASE_URL && !args.includes('--into-live')) {
        fail('TARGET_DATABASE_URL is the live database. Restore into a separate database first, check it, then switch over.');
    }

    // Decrypt every file and merge them into one set of rows
    const data: Record<string, any[]> = {};
    const manifest: Record<string, number> = {};
    const churchIds: string[] = [];
    console.log(`Key fingerprint in use: ${keyFingerprint()}`);
    for (const file of files) {
        const encrypted = fs.readFileSync(file);
        const payload = JSON.parse(zlib.gunzipSync(decryptBuffer(encrypted)).toString('utf8'));
        if (!['churchplus-backup', 'churchplus-platform-backup'].includes(payload?.format)) fail(`${file}: unknown backup format ${payload?.format}`);
        const rows = Object.values(payload.data || {}).reduce((a: number, r: any) => a + r.length, 0);
        console.log(`• ${file}\n    sha256 ${sha256Hex(encrypted)} · ${payload.format} v${payload.version} · created ${payload.createdAt}${payload.churchId ? ` · church ${payload.churchId}` : ''} · ${rows} rows`);
        if (payload.churchId) churchIds.push(payload.churchId);
        for (const [t, r] of Object.entries(payload.data || {}) as Array<[string, any[]]>) (data[t] ||= []).push(...r);
        for (const [t, n] of Object.entries(payload.tables || {}) as Array<[string, number]>) manifest[t] = (manifest[t] || 0) + n;
    }
    // The same row can be in two files (e.g. giving_payments in platform and church backups)
    for (const t of Object.keys(data)) {
        const seenIds = new Set<string>();
        const before = data[t].length;
        data[t] = data[t].filter((r) => (r.id === undefined ? true : seenIds.has(String(r.id)) ? false : (seenIds.add(String(r.id)), true)));
        if (data[t].length !== before) manifest[t] -= before - data[t].length;
    }

    const db = new Client({ connectionString: target, ssl: process.env.DB_SSL === 'true' ? { rejectUnauthorized: false } : undefined });
    await db.connect();
    try {
        for (const id of churchIds) {
            const exists = await db.query(`SELECT 1 FROM churches WHERE id = $1`, [id]).catch(() => ({ rowCount: 0 }));
            if (exists.rowCount) fail(`Church ${id} already exists in the target. Restore into an empty database.`);
        }

        // Column types (json/jsonb values must be sent as JSON text) and NOT NULL columns without defaults
        const { rows: colRows } = await db.query(
            `SELECT table_name, column_name, data_type, is_nullable, column_default
               FROM information_schema.columns WHERE table_schema = 'public'`
        );
        const cols = new Map<string, Map<string, { type: string; required: boolean }>>();
        for (const c of colRows) {
            if (!cols.has(c.table_name)) cols.set(c.table_name, new Map());
            cols.get(c.table_name)!.set(c.column_name, { type: c.data_type, required: c.is_nullable === 'NO' && c.column_default === null });
        }

        // Parents before children: order tables by their foreign keys
        const { rows: fks } = await db.query(
            `SELECT cl.relname AS child, rc.relname AS parent FROM pg_constraint con
               JOIN pg_class cl ON cl.oid = con.conrelid JOIN pg_class rc ON rc.oid = con.confrelid
              WHERE con.contype = 'f' AND cl.relname <> rc.relname`
        );
        // Foreign key columns by constraint name (to break reference loops)
        const { rows: fkCols } = await db.query(
            `SELECT con.conname, array_agg(a.attname ORDER BY a.attnum) AS cols
               FROM pg_constraint con JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = ANY(con.conkey)
              WHERE con.contype = 'f' GROUP BY con.conname`
        );
        const fkColumns = new Map<string, string[]>(fkCols.map((r: any) => [r.conname, Array.isArray(r.cols) ? r.cols : String(r.cols).replace(/^{|}$/g, '').split(',')]));
        const deferredLinks: Array<{ table: string; id: any; col: string; value: any }> = [];
        const names = Object.keys(data).filter((t) => cols.has(t));
        const skipped = Object.keys(data).filter((t) => !cols.has(t));
        const order: string[] = [];
        const seen = new Set<string>();
        const visit = (t: string, stack: Set<string>) => {
            if (seen.has(t) || stack.has(t)) return;
            stack.add(t);
            for (const fk of fks) if (fk.child === t && names.includes(fk.parent)) visit(fk.parent, stack);
            stack.delete(t);
            seen.add(t);
            order.push(t);
        };
        names.forEach((t) => visit(t, new Set()));

        await db.query('BEGIN');
        let inserted = 0;
        const counts: Record<string, number> = {};
        const secretOnly: Record<string, number> = {};
        // Rows that hit a foreign key whose parent comes later (cycles) are retried in later passes
        // Original order within each table (the audit hash chain is rebuilt in this order)
        for (const t of order) {
            const key = data[t][0] && ('seq' in data[t][0] ? 'seq' : 'created_at' in data[t][0] ? 'created_at' : null);
            if (key) data[t].sort((a, b) => (key === 'seq' ? Number(a.seq) - Number(b.seq) : String(a[key]).localeCompare(String(b[key]))));
        }
        let pending: Array<{ table: string; row: any }> = order.flatMap((table) => data[table].map((row) => ({ table, row })));
        for (let pass = 1; pass <= 6 && pending.length; pass++) {
            const retry: typeof pending = [];
            for (const { table, row } of pending) {
                const tcols = cols.get(table)!;
                const keys = Object.keys(row).filter((k) => tcols.has(k));
                const values = keys.map((k) => {
                    const v = row[k];
                    const t = tcols.get(k)!.type;
                    return v !== null && (t === 'json' || t === 'jsonb') ? JSON.stringify(v) : v;
                });
                // Columns stripped from backups: password hashes get an unusable placeholder
                // (users reset their password); rows that can't exist without another
                // secret (push tokens, one-time links) are skipped — they are re-created on use.
                let unrestorable = false;
                for (const [name, meta] of tcols) {
                    if (!meta.required || keys.includes(name)) continue;
                    if (/password|hash/.test(name)) {
                        keys.push(name);
                        values.push('!restored-reset-required');
                    } else if (SECRET_COLUMN.test(name)) {
                        unrestorable = true;
                    }
                }
                if (unrestorable) {
                    secretOnly[table] = (secretOnly[table] || 0) + 1;
                    continue;
                }
                if (table === 'users' && tcols.has('must_reset_password') && !keys.includes('must_reset_password')) {
                    keys.push('must_reset_password');
                    values.push(true);
                } else if (table === 'users' && tcols.has('must_reset_password')) {
                    values[keys.indexOf('must_reset_password')] = true;
                }
                const sql = `INSERT INTO ${quote(table)} (${keys.map(quote).join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')}) ON CONFLICT DO NOTHING`;
                await db.query('SAVEPOINT r');
                try {
                    const r = await db.query(sql, values);
                    await db.query('RELEASE SAVEPOINT r');
                    counts[table] = (counts[table] || 0) + (r.rowCount || 0);
                    inserted += r.rowCount || 0;
                } catch (e: any) {
                    await db.query('ROLLBACK TO SAVEPOINT r');
                    const linkCols = e.code === '23503' ? fkColumns.get(e.constraint) || [] : [];
                    const canBreak = pass >= 3 && row.id !== undefined && linkCols.length === 1 && row[linkCols[0]] != null
                        && cols.get(table)!.get(linkCols[0]) && !cols.get(table)!.get(linkCols[0])!.required;
                    if (canBreak) {
                        // Reference loop (A points at B, B at A): insert without the link, set it afterwards
                        deferredLinks.push({ table, id: row.id, col: linkCols[0], value: row[linkCols[0]] });
                        retry.push({ table, row: { ...row, [linkCols[0]]: null } });
                    } else if (e.code === '23503' && pass < 6) retry.push({ table, row });
                    else throw new Error(`${table}: ${e.message}`);
                }
            }
            pending = retry;
        }
        // Put back the links that were held back to break loops
        for (const l of deferredLinks) {
            await db.query(`UPDATE ${quote(l.table)} SET ${quote(l.col)} = $1 WHERE id = $2`, [l.value, l.id]);
        }
        if (deferredLinks.length) console.log(`  ${deferredLinks.length} circular link(s) restored after insert.`);

        // The audit chain is rebuilt on insert. Separately, check the chain the
        // BACKUP recorded: each hashed row must hash (with its recorded previous
        // hash) to its recorded hash, and link to the hashed row before it.
        const hashed = (data.audit_logs || []).filter((r) => r.row_hash && r.id);
        if (hashed.length) {
            const byChurch = new Map<string, any[]>();
            for (const r of hashed) {
                const k = r.church_id || 'platform';
                if (!byChurch.has(k)) byChurch.set(k, []);
                byChurch.get(k)!.push(r);
            }
            let breaks = 0;
            for (const [church, rows] of byChurch) {
                rows.sort((a, b) => Number(a.seq) - Number(b.seq));
                let prev: string | null = null;
                for (let i = 0; i < rows.length; i++) {
                    const r = rows[i];
                    const { rows: h } = await db.query(`SELECT audit_row_digest(a, $2) AS h FROM audit_logs a WHERE id = $1`, [r.id, r.prev_hash]);
                    const linked = i === 0 || r.prev_hash === prev;
                    if (h[0]?.h !== r.row_hash || !linked) {
                        breaks++;
                        console.log(`  ⚠ audit row ${r.id} (${church}, seq ${r.seq}): ${!linked ? 'previous row missing or changed' : 'content changed'}`);
                    }
                    prev = r.row_hash;
                }
            }
            console.log(breaks
                ? `  ⚠ The backed-up audit log had been altered before this backup (${breaks} break(s)). Treat as a security incident.`
                : `  ✓ Audit chain recorded in the backup is intact (${hashed.length} rows).`);
        }

        if (dryRun) {
            await db.query('ROLLBACK');
            console.log('Dry run: everything loaded, then rolled back.');
        } else {
            await db.query('COMMIT');
        }

        console.log('\nTable                          backup   restored');
        let mismatches = 0;
        for (const t of Object.keys(manifest).sort()) {
            const want = manifest[t];
            const got = skipped.includes(t) ? 'skipped' : counts[t] || 0;
            const recreated = secretOnly[t] || 0;
            const bad = typeof got === 'number' ? got + recreated !== want : true;
            if (bad) mismatches++;
            const note = recreated ? `   (${recreated} re-created on use: secret not in backup)` : '';
            console.log(`${bad ? '✗' : '✓'} ${t.padEnd(30)} ${String(want).padStart(6)}   ${String(got).padStart(8)}${note}`);
        }
        console.log(`\n${inserted} rows restored${skipped.length ? `; tables missing in target: ${skipped.join(', ')}` : ''}.`);
        if (mismatches) fail(`${mismatches} table(s) don't match the backup manifest.`);
        console.log(`✓ Restore ${dryRun ? 'dry run ' : ''}complete. Every user must reset their password before signing in.`);
    } finally {
        await db.end();
    }
})().catch((e) => fail(e.message));

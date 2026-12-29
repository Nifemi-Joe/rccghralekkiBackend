#!/usr/bin/env node
// db-tool.js — run database jobs without psql (for cPanel servers that don't
// have the PostgreSQL command-line tools). Uses the "pg" package the API
// already depends on. Reads DATABASE_URL from the environment or from .env.
//
//   node db-tool.js check                 version, connection, uuid-ossp
//   node db-tool.js extension             CREATE EXTENSION "uuid-ossp"
//   node db-tool.js load <file.sql>       load a plain-SQL dump (pg_dump --inserts)
//   node db-tool.js tables                list tables and row counts
//   node db-tool.js schema [out.sql]      write the full schema (no data) as SQL,
//                                         for rebuilding an empty database or a
//                                         restore test (no pg_dump needed)
//
// The whole file loads in ONE transaction: if any statement fails, nothing is kept.
const fs = require('fs');
const path = require('path');
const pg = require('pg');

try { require('dotenv').config({ path: path.join(__dirname, '.env') }); } catch { /* optional */ }

const url = process.env.DATABASE_URL;
if (!url) {
    console.error('DATABASE_URL is not set. Example:\n  DATABASE_URL="postgresql://rccghral_churchos:PASSWORD@localhost:5432/rccghral_churchos" node db-tool.js check');
    process.exit(1);
}
const ssl = process.env.DB_SSL === 'true' ? { rejectUnauthorized: false } : false;
const [cmd, file] = process.argv.slice(2);

(async () => {
    // DB_DRIVER=neon-ws: connect to Neon over WebSocket on port 443 (for hosts that block 5432)
    let client;
    if ((process.env.DB_DRIVER || '').toLowerCase() === 'neon-ws') {
        const neon = require('@neondatabase/serverless');
        neon.neonConfig.webSocketConstructor = require('ws');
        client = new neon.Client({ connectionString: url });
        console.log('Using Neon over WebSocket (port 443).');
    } else {
        client = new pg.Client({ connectionString: url, ssl, connectionTimeoutMillis: 10000 });
    }
    try {
        await client.connect();
    } catch (e) {
        // Network failures come back as an AggregateError with an empty message: show each attempt
        const parts = [e.message, e.code, ...(e.errors || []).map((x) => `${x.code || ''} ${x.address || ''}:${x.port || ''} ${x.message || ''}`.trim())].filter(Boolean);
        console.error(`Cannot connect: ${parts.join(' | ') || String(e)}`);
        const all = parts.join(' ');
        if (/ETIMEDOUT|EHOSTUNREACH|ENETUNREACH/.test(all)) console.error('The connection timed out: this server\'s firewall is probably blocking outgoing port 5432. Ask the host to allow outbound TCP 5432 to *.neon.tech, or set DB_DRIVER=neon-ws to connect over port 443.');
        if (/ENOTFOUND|EAI_AGAIN/.test(all)) console.error('The host name in DATABASE_URL could not be found. Copy the Neon connection string again.');
        if (/endpoint .* not found|Endpoint ID/i.test(all)) console.error('Neon could not match the endpoint. Use the full connection string from Neon → Connect, unchanged.');
        if (/ECONNREFUSED/.test(e.message)) console.error('The connection was refused: check the host and port in DATABASE_URL, or ask the host whether outgoing port 5432 is blocked.');
        if (/password authentication/.test(e.message)) console.error('Wrong user or password. Reset the password in cPanel → PostgreSQL Databases.');
        if (/does not exist/.test(e.message)) console.error('Database or user name is wrong. cPanel adds your account prefix, e.g. rccghral_churchos.');
        process.exit(1);
    }
    try {
        if (cmd === 'check') {
            const v = await client.query('SELECT version() AS v, current_user AS u, current_database() AS d');
            console.log(`Connected as ${v.rows[0].u} to ${v.rows[0].d}\n${v.rows[0].v}`);
            const num = Number((await client.query('SHOW server_version_num')).rows[0].server_version_num);
            console.log(num >= 120000 ? 'Version OK.' : num >= 90600 ? 'Version works (12+ recommended).' : 'Version too old: the app needs PostgreSQL 9.6 or newer.');
            const ext = await client.query(`SELECT name, installed_version FROM pg_available_extensions WHERE name = 'uuid-ossp'`);
            console.log(ext.rows[0] ? `uuid-ossp: ${ext.rows[0].installed_version ? 'installed' : 'available, not installed yet (run: node db-tool.js extension)'}` : 'uuid-ossp: NOT available on this server — ask your host to install postgresql-contrib.');
        } else if (cmd === 'extension') {
            await client.query('CREATE EXTENSION IF NOT EXISTS "uuid-ossp"');
            console.log('uuid-ossp is installed.');
        } else if (cmd === 'tables') {
            const { rows } = await client.query(`SELECT relname AS t, n_live_tup AS n FROM pg_stat_user_tables ORDER BY relname`);
            for (const r of rows) console.log(`${String(r.n).padStart(10)}  ${r.t}`);
            console.log(`${rows.length} tables`);
        } else if (cmd === 'load') {
            if (!file || !fs.existsSync(file)) throw new Error('Give the path to the .sql file: node db-tool.js load ~/churchos.sql');
            let sql = fs.readFileSync(file, 'utf8');
            if (/^COPY .* FROM stdin;/m.test(sql)) {
                throw new Error('This dump uses COPY blocks, which need psql. Re-create it with --inserts (see DEPLOY_CPANEL.md).');
            }
            // psql meta-commands (\restrict, \connect, …) and settings older servers don't know
            sql = sql
                .split('\n')
                .filter((l) => !/^\\/.test(l))
                .filter((l) => !/^SET (transaction_timeout|default_table_access_method|xmloption|row_security)\b/.test(l))
                .join('\n')
                .replace(/^CREATE SCHEMA public;$/m, 'CREATE SCHEMA IF NOT EXISTS public;')
                .replace(/^COMMENT ON SCHEMA public IS .*$/m, '');
            console.log(`Loading ${(sql.length / 1048576).toFixed(1)} MB in one transaction…`);
            const t = Date.now();
            await client.query('BEGIN');
            try {
                await client.query(sql);
                await client.query('COMMIT');
            } catch (e) {
                await client.query('ROLLBACK').catch(() => undefined);
                throw new Error(`${e.message}${e.position ? ` (near character ${e.position})` : ''}. Nothing was loaded.`);
            }
            console.log(`Done in ${((Date.now() - t) / 1000).toFixed(1)}s.`);
        } else if (cmd === 'schema') {
            const sql = await exportSchema(client);
            if (file) {
                fs.writeFileSync(file, sql);
                console.log(`Schema written to ${file} (${(sql.length / 1024).toFixed(0)} KB).`);
            } else {
                process.stdout.write(sql);
            }
        } else {
            console.log('Usage: node db-tool.js check | extension | tables | load <file.sql> | schema [out.sql]');
        }
    } catch (e) {
        console.error(`Error: ${e.message}`);
        process.exitCode = 1;
    } finally {
        await client.end();
    }
})();


/**
 * The whole public schema as plain SQL, built from the catalog (pg_get_*def),
 * in an order that loads into an empty database: extensions, enum types,
 * sequences, tables, functions, views, constraints, foreign keys, indexes,
 * triggers, sequence ownership. No data.
 */
async function exportSchema(client) {
    const q = async (sql) => (await client.query(sql)).rows;
    const ident = (s) => '"' + String(s).replace(/"/g, '""') + '"';
    const out = [];
    const v = (await q('SELECT version() AS v, current_database() AS d'))[0];
    out.push(`-- ChurchOS schema export ${new Date().toISOString()}`);
    out.push(`-- Source: ${v.d} — ${v.v}`);
    out.push('SET check_function_bodies = false;');
    out.push('CREATE SCHEMA IF NOT EXISTS public;', '');

    for (const r of await q(`SELECT extname FROM pg_extension WHERE extname <> 'plpgsql' ORDER BY extname`)) {
        out.push(`CREATE EXTENSION IF NOT EXISTS ${ident(r.extname)};`);
    }
    out.push('');

    for (const r of await q(`SELECT t.typname, array_agg(e.enumlabel ORDER BY e.enumsortorder) AS labels
                               FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid JOIN pg_namespace n ON n.oid = t.typnamespace
                              WHERE n.nspname = 'public' GROUP BY t.typname ORDER BY t.typname`)) {
        const labels = (Array.isArray(r.labels) ? r.labels : String(r.labels).replace(/^{|}$/g, '').split(',')).map((l) => `'${String(l).replace(/'/g, "''")}'`);
        out.push(`CREATE TYPE ${ident(r.typname)} AS ENUM (${labels.join(', ')});`);
    }

    for (const r of await q(`SELECT sequence_name, data_type, start_value, increment FROM information_schema.sequences WHERE sequence_schema = 'public' ORDER BY sequence_name`)) {
        out.push(`CREATE SEQUENCE IF NOT EXISTS ${ident(r.sequence_name)} AS ${r.data_type} START ${r.start_value} INCREMENT ${r.increment};`);
    }
    out.push('');

    const tables = await q(`SELECT c.oid, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                             WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') ORDER BY c.relname`);
    for (const t of tables) {
        const cols = await q(`SELECT a.attname, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull, a.attidentity,
                                     pg_get_expr(d.adbin, d.adrelid) AS def
                                FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
                               WHERE a.attrelid = ${t.oid} AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`);
        const lines = cols.map((c) => {
            let line = `    ${ident(c.attname)} ${c.type}`;
            if (c.attidentity === 'a') line += ' GENERATED ALWAYS AS IDENTITY';
            else if (c.attidentity === 'd') line += ' GENERATED BY DEFAULT AS IDENTITY';
            else if (c.def) line += ` DEFAULT ${c.def}`;
            if (c.attnotnull) line += ' NOT NULL';
            return line;
        });
        out.push(`CREATE TABLE IF NOT EXISTS ${ident(t.relname)} (\n${lines.join(',\n')}\n);`);
    }
    out.push('');

    for (const r of await q(`SELECT p.oid, pg_get_functiondef(p.oid) AS def FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                              WHERE n.nspname = 'public' AND p.prokind IN ('f', 'p')
                                AND NOT EXISTS (SELECT 1 FROM pg_depend dp WHERE dp.objid = p.oid AND dp.deptype = 'e')
                              ORDER BY p.proname`)) {
        out.push(`${r.def.trim()};`, '');
    }

    for (const r of await q(`SELECT viewname, definition FROM pg_views WHERE schemaname = 'public' ORDER BY viewname`)) {
        out.push(`CREATE OR REPLACE VIEW ${ident(r.viewname)} AS\n${r.definition.trim()}`, '');
    }

    const cons = await q(`SELECT con.contype, cl.relname AS tbl, con.conname, pg_get_constraintdef(con.oid) AS def
                            FROM pg_constraint con JOIN pg_class cl ON cl.oid = con.conrelid JOIN pg_namespace n ON n.oid = cl.relnamespace
                           WHERE n.nspname = 'public' AND con.contype IN ('p', 'u', 'c', 'x', 'f')
                           ORDER BY CASE con.contype WHEN 'p' THEN 0 WHEN 'u' THEN 1 WHEN 'c' THEN 2 WHEN 'x' THEN 3 ELSE 4 END, cl.relname, con.conname`);
    for (const c of cons) out.push(`ALTER TABLE ${ident(c.tbl)} ADD CONSTRAINT ${ident(c.conname)} ${c.def};`);
    out.push('');

    for (const r of await q(`SELECT indexdef FROM pg_indexes i WHERE schemaname = 'public'
                               AND NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conname = i.indexname) ORDER BY tablename, indexname`)) {
        out.push(`${r.indexdef};`);
    }
    out.push('');

    for (const r of await q(`SELECT pg_get_triggerdef(tg.oid) AS def FROM pg_trigger tg JOIN pg_class c ON c.oid = tg.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
                              WHERE n.nspname = 'public' AND NOT tg.tgisinternal ORDER BY c.relname, tg.tgname`)) {
        out.push(`${r.def};`);
    }
    out.push('');

    for (const r of await q(`SELECT s.relname AS seq, t.relname AS tbl, a.attname AS col
                               FROM pg_class s JOIN pg_depend d ON d.objid = s.oid AND d.deptype IN ('a', 'i')
                               JOIN pg_class t ON t.oid = d.refobjid JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = d.refobjsubid
                               JOIN pg_namespace n ON n.oid = s.relnamespace
                              WHERE s.relkind = 'S' AND n.nspname = 'public' ORDER BY s.relname`)) {
        out.push(`ALTER SEQUENCE ${ident(r.seq)} OWNED BY ${ident(r.tbl)}.${ident(r.col)};`);
    }
    return out.join('\n') + '\n';
}

import { Pool } from 'pg';
import dotenv from 'dotenv';
import logger from './logger';

dotenv.config();

const isProduction = process.env.NODE_ENV === 'production';

// SSL: on by default in production (Neon, Render, Supabase need it).
// Set DB_SSL=false for a database on the same server, e.g. cPanel's
// PostgreSQL on localhost, which normally has SSL switched off.
const useSsl = process.env.DB_SSL === 'false' ? false : isProduction || process.env.DB_SSL === 'true';

// DB_DRIVER=neon-ws connects to Neon over a secure WebSocket on port 443
// instead of the normal PostgreSQL port 5432. Use it on hosts whose firewall
// blocks outgoing 5432 (common on shared cPanel hosting). It behaves like the
// normal driver: sessions, transactions and advisory locks all work.
export const dbDriver = (process.env.DB_DRIVER || 'pg').toLowerCase();

const poolOptions = {
    connectionString: process.env.DATABASE_URL,
    // Shared hosting limits connections per database user; lower it there (e.g. 5)
    max: Math.max(1, Number(process.env.DB_POOL_MAX || 20)),
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
};

const createPool = (): Pool => {
    if (dbDriver === 'neon-ws') {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const neon = require('@neondatabase/serverless');
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        neon.neonConfig.webSocketConstructor = require('ws');
        // TLS is handled by the wss:// connection itself
        return new neon.Pool(poolOptions) as unknown as Pool;
    }
    return new Pool({
        ...poolOptions,
        ssl: useSsl ? { rejectUnauthorized: process.env.DB_SSL_REJECT_UNAUTHORIZED === 'true' } : false,
    });
};

export const pool = createPool();

pool.on('connect', () => {
    logger.info(`🗄️  Database connected successfully (${dbDriver === 'neon-ws' ? 'Neon over WebSocket, port 443' : 'PostgreSQL, port 5432'})`);
});

pool.on('error', (err: any) => {
    // Idle clients can be dropped by the host (e.g. Neon autosuspend). The pool
    // discards the broken client automatically, so log instead of crashing.
    logger.error('Unexpected idle database client error:', err);
});

export const testConnection = async (): Promise<boolean> => {
    try {
        const client = await pool.connect();
        await client.query('SELECT NOW()');
        client.release();
        logger.info('✅ Database connection test successful');
        return true;
    } catch (error) {
        logger.error('❌ Database connection test failed:', error);
        return false;
    }
};
/**
 * Make the API read database times the way the database wrote them.
 * Columns are TIMESTAMP WITHOUT TIME ZONE filled by NOW() in the database's own
 * zone; the pg driver reads them in the API process's zone. If the two differ
 * (e.g. cPanel server on Africa/Lagos, PostgreSQL on UTC), every comparison
 * with the server clock is off by the difference — sessions, lockouts and code
 * expiry all break. So the API adopts the database's zone at start-up.
 */
export const alignTimeZoneWithDatabase = async (): Promise<void> => {
    try {
        const { rows } = await pool.query('SHOW TIMEZONE');
        const dbZone = String(rows[0]?.TimeZone || rows[0]?.timezone || '');
        const appZone = process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone;
        if (dbZone && dbZone !== appZone) {
            process.env.TZ = dbZone;
            // eslint-disable-next-line no-console
            console.warn(`Time zone: API was ${appZone}, database is ${dbZone} — API now uses ${dbZone} so stored times compare correctly.`);
        }
    } catch {
        /* connection problems are reported by the normal start-up checks */
    }
};

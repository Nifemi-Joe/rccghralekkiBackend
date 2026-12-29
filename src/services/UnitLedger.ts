// src/services/UnitLedger.ts
// Race-free credit/debit of a church's messaging units. Every movement is a
// single conditional UPDATE plus a ledger row inside one transaction, so two
// concurrent sends can never overdraw a wallet.
import { PoolClient } from 'pg';
import { pool } from '@config/database';
import { AppError } from '@utils/AppError';

export type Channel = 'sms' | 'email' | 'whatsapp' | 'voice';
export const CHANNELS: Channel[] = ['sms', 'email', 'whatsapp', 'voice'];

const col = (channel: Channel) => {
    if (!CHANNELS.includes(channel)) throw new AppError(`Invalid channel ${channel}`, 400);
    return `${channel}_balance`;
};

async function ensureWallet(client: PoolClient | typeof pool, churchId: string) {
    // NOT EXISTS (rather than ON CONFLICT) so this works even where the live
    // wallets table has no unique constraint on church_id.
    await client.query(
        `INSERT INTO wallets (church_id) SELECT $1::uuid WHERE NOT EXISTS (SELECT 1 FROM wallets WHERE church_id = $1::uuid)`,
        [churchId]
    );
}

export async function getBalances(churchId: string): Promise<Record<Channel, number>> {
    await ensureWallet(pool, churchId);
    const { rows } = await pool.query(
        `SELECT sms_balance, email_balance, whatsapp_balance, voice_balance FROM wallets WHERE church_id = $1`,
        [churchId]
    );
    const r = rows[0] || {};
    return {
        sms: Number(r.sms_balance) || 0,
        email: Number(r.email_balance) || 0,
        whatsapp: Number(r.whatsapp_balance) || 0,
        voice: Number(r.voice_balance) || 0,
    };
}

export async function debitUnits(
    churchId: string,
    channel: Channel,
    units: number,
    details: { reference: string; description: string; userId?: string; metadata?: any }
): Promise<{ balanceAfter: number }> {
    if (units <= 0) return { balanceAfter: (await getBalances(churchId))[channel] };
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await ensureWallet(client, churchId);
        const c = col(channel);
        const { rows } = await client.query(
            `UPDATE wallets SET ${c} = ${c} - $2, updated_at = NOW()
             WHERE church_id = $1 AND ${c} >= $2
             RETURNING ${c} AS balance`,
            [churchId, units]
        );
        if (!rows[0]) {
            const { rows: cur } = await client.query(`SELECT ${c} AS balance FROM wallets WHERE church_id = $1`, [churchId]);
            throw new AppError(
                `Insufficient ${channel.toUpperCase()} units: ${units} needed, ${Number(cur[0]?.balance) || 0} available. Buy units from Wallet → Buy Units.`,
                402
            );
        }
        const after = Number(rows[0].balance);
        await client.query(
            `INSERT INTO wallet_transactions (church_id, type, channel, units, balance_before, balance_after, reference, description, status, metadata, created_by)
             VALUES ($1, 'debit', $2, $3, $4, $5, $6, $7, 'completed', $8, $9)`,
            [churchId, channel, units, after + units, after, details.reference, details.description, JSON.stringify(details.metadata || {}), details.userId || null]
        );
        await client.query('COMMIT');
        return { balanceAfter: after };
    } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
    } finally {
        client.release();
    }
}

export async function creditUnits(
    churchId: string,
    channel: Channel,
    units: number,
    details: { type?: 'credit' | 'bonus' | 'refund'; reference: string; description: string; amount?: number; paymentMethod?: string; paymentReference?: string; userId?: string; metadata?: any },
    existingClient?: PoolClient
): Promise<{ balanceAfter: number }> {
    const client = existingClient || (await pool.connect());
    const own = !existingClient;
    try {
        if (own) await client.query('BEGIN');
        await ensureWallet(client, churchId);
        const c = col(channel);
        const { rows } = await client.query(
            `UPDATE wallets SET ${c} = ${c} + $2, updated_at = NOW() WHERE church_id = $1 RETURNING ${c} AS balance`,
            [churchId, units]
        );
        const after = Number(rows[0].balance);
        await client.query(
            `INSERT INTO wallet_transactions (church_id, type, channel, units, amount, balance_before, balance_after, reference, description,
                                              payment_method, payment_reference, status, metadata, created_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'completed',$12,$13)`,
            [churchId, details.type || 'credit', channel, units, details.amount ?? null, after - units, after, details.reference,
             details.description, details.paymentMethod || null, details.paymentReference || null, JSON.stringify(details.metadata || {}), details.userId || null]
        );
        if (own) await client.query('COMMIT');
        return { balanceAfter: after };
    } catch (error) {
        if (own) await client.query('ROLLBACK').catch(() => undefined);
        throw error;
    } finally {
        if (own) client.release();
    }
}

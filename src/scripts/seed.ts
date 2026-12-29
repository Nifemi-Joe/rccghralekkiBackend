// src/scripts/seed.ts
// Default messaging prices and unit packages. Safe to run any number of times:
//   • existing prices are kept (add --force-prices to reset them to these defaults)
//   • a package is only added if one with the same name and channel doesn't exist
//
//   npm run seed                      (after npm run build — production / cPanel)
//   npm run seed:dev                  (straight from TypeScript — your computer)
//   npm run seed -- --force-prices    (reset prices to the defaults below)
import { Pool } from 'pg';
import * as dotenv from 'dotenv';

dotenv.config();

if (!process.env.DATABASE_URL) {
    console.error('DATABASE_URL is not set. Put it in .env or export it before running the seed.');
    process.exit(1);
}

// Same SSL rule as the API: on in production unless DB_SSL=false (e.g. cPanel localhost)
const useSsl = process.env.DB_SSL === 'false' ? false : process.env.NODE_ENV === 'production' || process.env.DB_SSL === 'true' || /sslmode=require/.test(process.env.DATABASE_URL);
const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: useSsl ? { rejectUnauthorized: process.env.DB_SSL_REJECT_UNAUTHORIZED === 'true' } : false,
});
const FORCE_PRICES = process.argv.includes('--force-prices');
let failures = 0;

/** Creates the two tables if this database doesn't have them yet (no-op otherwise). */
async function ensureTables(): Promise<void> {
    await pool.query(`
        CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
        CREATE TABLE IF NOT EXISTS messaging_pricing (
            id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
            channel VARCHAR(20) NOT NULL,
            country_code VARCHAR(5) NOT NULL,
            country_name VARCHAR(100) NOT NULL,
            cost_per_unit DECIMAL(12, 4) NOT NULL DEFAULT 0,
            sell_price DECIMAL(12, 4) NOT NULL DEFAULT 0,
            currency VARCHAR(3) NOT NULL DEFAULT 'NGN',
            is_active BOOLEAN NOT NULL DEFAULT true,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            UNIQUE (channel, country_code)
        );
        CREATE TABLE IF NOT EXISTS unit_packages (
            id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
            name VARCHAR(100) NOT NULL,
            channel VARCHAR(20) NOT NULL,
            units INTEGER NOT NULL,
            price DECIMAL(12, 2) NOT NULL,
            bonus_units INTEGER NOT NULL DEFAULT 0,
            discount_percent DECIMAL(5, 2) NOT NULL DEFAULT 0,
            currency VARCHAR(3) NOT NULL DEFAULT 'NGN',
            is_popular BOOLEAN NOT NULL DEFAULT false,
            is_active BOOLEAN NOT NULL DEFAULT true,
            sort_order INTEGER NOT NULL DEFAULT 0,
            description TEXT,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
    `);
}

async function seedPricing(): Promise<void> {
    console.log('Seeding default pricing...');

    const pricing = [
        // SMS
        { channel: 'sms', code: 'NG', name: 'Nigeria', cost: 2.5, sell: 5.0 },
        { channel: 'sms', code: 'US', name: 'United States', cost: 10, sell: 20 },
        { channel: 'sms', code: 'GB', name: 'United Kingdom', cost: 8, sell: 16 },
        { channel: 'sms', code: 'GH', name: 'Ghana', cost: 3, sell: 9 },
        { channel: 'sms', code: 'KE', name: 'Kenya', cost: 3.5, sell: 10 },

        // Email
        { channel: 'email', code: 'NG', name: 'Nigeria', cost: 0.5, sell: 3.0 },
        { channel: 'email', code: 'US', name: 'United States', cost: 0.5, sell: 3.0 },
        { channel: 'email', code: 'GB', name: 'United Kingdom', cost: 0.5, sell: 3.0 },

        // WhatsApp
        { channel: 'whatsapp', code: 'NG', name: 'Nigeria', cost: 5, sell: 15 },
        { channel: 'whatsapp', code: 'US', name: 'United States', cost: 12, sell: 25 },
        { channel: 'whatsapp', code: 'GB', name: 'United Kingdom', cost: 10, sell: 20 },

        // Voice
        { channel: 'voice', code: 'NG', name: 'Nigeria', cost: 15, sell: 30 },
        { channel: 'voice', code: 'US', name: 'United States', cost: 20, sell: 40 },
        { channel: 'voice', code: 'GB', name: 'United Kingdom', cost: 18, sell: 35 },
    ];

    for (const p of pricing) {
        try {
            await pool.query(
                FORCE_PRICES
                    ? `INSERT INTO messaging_pricing (channel, country_code, country_name, cost_per_unit, sell_price)
                       VALUES ($1, $2, $3, $4, $5)
                       ON CONFLICT (channel, country_code) DO UPDATE SET cost_per_unit = EXCLUDED.cost_per_unit, sell_price = EXCLUDED.sell_price`
                    : `INSERT INTO messaging_pricing (channel, country_code, country_name, cost_per_unit, sell_price)
                       VALUES ($1, $2, $3, $4, $5)
                       ON CONFLICT (channel, country_code) DO NOTHING`,
                [p.channel, p.code, p.name, p.cost, p.sell]
            );
            console.log(`✓ Pricing ${p.channel} - ${p.code}${FORCE_PRICES ? ' (reset)' : ''}`);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            console.error(`✗ Failed to seed ${p.channel} - ${p.code}:`, message);
            failures++;
        }
    }
}

async function seedPackages(): Promise<void> {
    console.log('Seeding default packages...');

    const packages = [
        // SMS Packages
        { name: 'SMS Starter', channel: 'sms', units: 100, price: 350, bonus: 0, discount: 0, popular: false, order: 1, description: null },
        { name: 'SMS Basic', channel: 'sms', units: 500, price: 1500, bonus: 50, discount: 5, popular: false, order: 2, description: null },
        { name: 'SMS Professional', channel: 'sms', units: 1000, price: 2800, bonus: 150, discount: 10, popular: true, order: 3, description: null },
        { name: 'SMS Enterprise', channel: 'sms', units: 5000, price: 12000, bonus: 1000, discount: 15, popular: false, order: 4, description: null },

        // Email Packages
        { name: 'Email Starter', channel: 'email', units: 500, price: 500, bonus: 0, discount: 0, popular: false, order: 1, description: null },
        { name: 'Email Basic', channel: 'email', units: 2000, price: 1800, bonus: 200, discount: 5, popular: false, order: 2, description: null },
        { name: 'Email Professional', channel: 'email', units: 5000, price: 4000, bonus: 750, discount: 10, popular: true, order: 3, description: null },
        { name: 'Email Enterprise', channel: 'email', units: 20000, price: 14000, bonus: 5000, discount: 15, popular: false, order: 4, description: null },

        // WhatsApp Packages
        { name: 'WhatsApp Starter', channel: 'whatsapp', units: 50, price: 375, bonus: 0, discount: 0, popular: false, order: 1, description: null },
        { name: 'WhatsApp Basic', channel: 'whatsapp', units: 200, price: 1400, bonus: 20, discount: 5, popular: false, order: 2, description: null },
        { name: 'WhatsApp Professional', channel: 'whatsapp', units: 500, price: 3200, bonus: 75, discount: 10, popular: true, order: 3, description: null },
        { name: 'WhatsApp Enterprise', channel: 'whatsapp', units: 2000, price: 11500, bonus: 500, discount: 15, popular: false, order: 4, description: null },

        // Voice Packages
        { name: 'Voice Starter', channel: 'voice', units: 25, price: 550, bonus: 0, discount: 0, popular: false, order: 1, description: null },
        { name: 'Voice Basic', channel: 'voice', units: 100, price: 2000, bonus: 10, discount: 5, popular: false, order: 2, description: null },
        { name: 'Voice Professional', channel: 'voice', units: 250, price: 4800, bonus: 35, discount: 10, popular: true, order: 3, description: null },

        // Combo Packages
        { name: 'Starter Combo', channel: 'combo', units: 150, price: 800, bonus: 0, discount: 0, popular: false, order: 1, description: '100 SMS + 50 Emails' },
        { name: 'Growth Combo', channel: 'combo', units: 750, price: 3500, bonus: 100, discount: 10, popular: true, order: 2, description: '500 SMS + 200 Emails + 50 WhatsApp' },
        { name: 'Business Combo', channel: 'combo', units: 2000, price: 8500, bonus: 400, discount: 15, popular: false, order: 3, description: '1000 SMS + 500 Emails + 200 WhatsApp + 50 Voice' },
    ];

    for (const pkg of packages) {
        try {
            const r = await pool.query(
                `INSERT INTO unit_packages (name, channel, units, price, bonus_units, discount_percent, is_popular, sort_order, description)
                 SELECT $1::varchar, $2::varchar, $3::int, $4::numeric, $5::int, $6::numeric, $7::boolean, $8::int, $9::text
                  WHERE NOT EXISTS (SELECT 1 FROM unit_packages WHERE name = $1::varchar AND channel = $2::varchar)`,
                [pkg.name, pkg.channel, pkg.units, pkg.price, pkg.bonus, pkg.discount, pkg.popular, pkg.order, pkg.description]
            );
            console.log(r.rowCount ? `✓ Package added: ${pkg.name}` : `• Package already there: ${pkg.name}`);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            console.error(`✗ Failed to seed ${pkg.name}:`, message);
            failures++;
        }
    }
}

async function seed(): Promise<void> {
    try {
        await ensureTables();
        await seedPricing();
        await seedPackages();
        if (failures) throw new Error(`${failures} item(s) failed — see the ✗ lines above`);
        console.log('All seeding completed successfully!');
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error('Seeding failed:', message);
        throw error;
    } finally {
        await pool.end();
    }
}

seed().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Seed script failed:', message);
    process.exit(1);
});
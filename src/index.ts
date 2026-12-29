import { alignTimeZoneWithDatabase } from './config/database';
import './registerAliases';
import app from './server';
import logger from '@config/logger';
import { pool } from '@config/database';
import { getJwtSecret, getJwtRefreshSecret } from '@config/security';
import { getDataKey } from '@utils/crypto';
import { PricingService } from '@services/PricingService';
import { runMigrations } from './database/migrate';
import { startCronJobs, stopCronJobs } from './jobs';

const PORT = process.env.PORT || 3000;

const startServer = async () => {
    try {
        // Fail fast on insecure configuration in production
        getJwtSecret();
        getJwtRefreshSecret();
        // Encryption key for MFA secrets and backups (required in production)
        getDataKey();

        await pool.query('SELECT NOW()');
        logger.info('Database connected successfully');

        // Read stored times in the database's own time zone (see alignTimeZoneWithDatabase)
        await alignTimeZoneWithDatabase();

        if (process.env.RUN_MIGRATIONS !== 'false') {
            await runMigrations();
        }

        if (process.env.SEED_PRICING === 'true') {
            const pricingService = new PricingService();
            await pricingService.seedDefaultPricing();
            logger.info('Default pricing seeded');
        }

        if (process.env.DISABLE_CRON !== 'true') {
            startCronJobs();
        }

        const server = app.listen(PORT, () => {
            logger.info(`Server is running on port ${PORT}`);
            logger.info(`Environment: ${process.env.NODE_ENV || 'development'}`);
        });

        const shutdown = (signal: string) => {
            logger.info(`${signal} received, shutting down gracefully...`);
            stopCronJobs();
            server.close(() => {
                pool.end(() => {
                    logger.info('Database pool closed');
                    process.exit(0);
                });
            });
            setTimeout(() => process.exit(1), 10000).unref();
        };
        process.on('SIGTERM', () => shutdown('SIGTERM'));
        process.on('SIGINT', () => shutdown('SIGINT'));
    } catch (error) {
        logger.error('Failed to start server:', error);
        process.exit(1);
    }
};

process.on('unhandledRejection', (err: Error) => {
    // Log but keep serving: one failed background promise should not take the API down.
    logger.error('Unhandled Rejection:', err);
});

process.on('uncaughtException', (err: Error) => {
    logger.error('Uncaught Exception:', err);
    stopCronJobs();
    process.exit(1);
});

startServer();

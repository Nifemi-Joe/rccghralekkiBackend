// src/scripts/backupAll.ts
// Take a full manual backup now: the platform file plus one file per church that
// is not deleted — the same set the nightly job makes. Use it before a release and
// right after one (new baseline), and before a restore test.
//
//   npm run backup:all
//
// Prints each file and exits 1 if any backup failed or was only partly stored.
import '../registerAliases';
import dotenv from 'dotenv';

dotenv.config();

const main = async () => {
    // Load after dotenv so the services see the environment.
    const { pool } = await import('@config/database');
    const { backupService } = await import('@services/BackupService');

    const started = Date.now();
    let failed = 0;
    let partial = 0;
    let rows = 0;
    let bytes = 0;
    const report = (label: string, r: any) => {
        const bad = (r.destinations || []).filter((d: any) => !d.ok);
        if (bad.length) partial++;
        rows += r.rows || 0;
        bytes += r.sizeBytes || 0;
        console.log(`${bad.length ? '⚠' : '✓'} ${label}: ${r.fileName} · ${r.rows} rows · ${r.sizeBytes} bytes · ${(r.destinations || [])
            .map((d: any) => `${d.driver}${d.ok ? '' : ' FAILED'}`).join(', ')}`);
    };

    try {
        report('platform', await backupService.backupPlatform('manual'));
    } catch (e: any) {
        failed++;
        console.error(`✗ platform: ${e.message}`);
    }

    const { rows: churches } = await pool.query(`SELECT id, name FROM churches WHERE deleted_at IS NULL ORDER BY name`);
    for (const c of churches) {
        try {
            report(c.name || c.id, await backupService.backupChurch(c.id, 'manual'));
        } catch (e: any) {
            failed++;
            console.error(`✗ ${c.name || c.id}: ${e.message}`);
        }
    }

    console.log(`\n${churches.length} churches + platform · ${rows} rows · ${bytes} bytes · ${((Date.now() - started) / 1000).toFixed(2)} s`);
    if (failed || partial) console.log(`${failed} failed, ${partial} stored to only some destinations — see Platform console → Backups.`);
    await pool.end().catch(() => undefined);
    process.exit(failed || partial ? 1 : 0);
};

main().catch((e) => {
    console.error(e);
    process.exit(1);
});

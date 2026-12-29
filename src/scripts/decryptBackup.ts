// src/scripts/decryptBackup.ts
// Restore helper for encrypted WorkDrive backups.
//   npm run backup:decrypt -- churchplus-<church>-<stamp>.json.gz.enc [out.json]
// Needs the same DATA_ENCRYPTION_KEY that was set when the backup was made
// (backup_runs.key_fingerprint shows which key that was).
import '../registerAliases';
import fs from 'fs';
import zlib from 'zlib';
import dotenv from 'dotenv';
import { decryptBuffer, keyFingerprint, sha256Hex } from '@utils/crypto';

dotenv.config();

const [input, output] = process.argv.slice(2);
if (!input) {
    console.error('Usage: npm run backup:decrypt -- <file.json.gz.enc> [out.json]');
    process.exit(1);
}
const encrypted = fs.readFileSync(input);
console.log(`File sha256: ${sha256Hex(encrypted)} | key fingerprint in use: ${keyFingerprint()}`);
const json = zlib.gunzipSync(decryptBuffer(encrypted)).toString('utf8');
const parsed = JSON.parse(json);
const out = output || input.replace(/\.json\.gz\.enc$/, '') + '.json';
fs.writeFileSync(out, JSON.stringify(parsed, null, 2), { mode: 0o600 });
console.log(`Decrypted ${Object.keys(parsed.data || {}).length} tables for church ${parsed.churchId} (created ${parsed.createdAt}) → ${out}`);
console.log('This file contains personal data: keep it encrypted at rest and delete it when you are done.');

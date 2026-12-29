// src/utils/fileSafety.ts
// Upload safety (Secure Development Guide: input — safe file uploads, A.8.7).
//   1. The file's bytes must match an allowed kind (the browser's declared type
//      and the file name are not trusted).
//   2. The name must match that kind.
//   3. A malware scan through ClamAV (clamd) when CLAMAV_HOST is set.
// Files are held in memory and stored through FileStorage (R2 or a private
// folder outside the web root), never served as static files.
import net from 'net';
import { Request, Response, NextFunction } from 'express';
import { AppError } from '@utils/AppError';
import logger from '@config/logger';

export type FileKind = 'pdf' | 'png' | 'jpeg' | 'ooxml' | 'ole' | 'csv' | 'text' | 'webp' | 'gif' | 'mp4' | 'webm' | 'mp3';

const EXTENSIONS: Record<FileKind, string[]> = {
    pdf: ['pdf'],
    png: ['png'],
    jpeg: ['jpg', 'jpeg'],
    ooxml: ['docx', 'xlsx', 'pptx'],
    ole: ['doc', 'xls'],
    csv: ['csv'],
    text: ['txt'],
    webp: ['webp'],
    gif: ['gif'],
    mp4: ['mp4', 'm4v', 'mov', 'm4a'],
    webm: ['webm'],
    mp3: ['mp3'],
};

export const MIME_FOR: Partial<Record<FileKind, string>> = {
    png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
    mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', pdf: 'application/pdf',
};

const startsWith = (buf: Buffer, bytes: number[]) => bytes.every((b, i) => buf[i] === b);

const looksLikeText = (buf: Buffer): boolean => {
    const sample = buf.subarray(0, 64 * 1024);
    if (sample.includes(0)) return false;
    try {
        new TextDecoder('utf-8', { fatal: true }).decode(sample.subarray(0, sample.length - 4));
        return true;
    } catch {
        return false;
    }
};

/** Work out what the bytes really are (or null if none of the allowed kinds). */
export const sniffKind = (buf: Buffer): FileKind | null => {
    if (buf.length < 4) return looksLikeText(buf) ? 'text' : null;
    if (startsWith(buf, [0x25, 0x50, 0x44, 0x46])) return 'pdf';                     // %PDF
    if (startsWith(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png';
    if (startsWith(buf, [0xff, 0xd8, 0xff])) return 'jpeg';
    if (startsWith(buf, [0x52, 0x49, 0x46, 0x46]) && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
    if (buf.subarray(0, 6).toString('latin1') === 'GIF87a' || buf.subarray(0, 6).toString('latin1') === 'GIF89a') return 'gif';
    // ISO base media (MP4, MOV, M4A): 'ftyp' box at offset 4
    if (buf.length >= 12 && buf.subarray(4, 8).toString('latin1') === 'ftyp') return 'mp4';
    if (startsWith(buf, [0x1a, 0x45, 0xdf, 0xa3])) return 'webm';
    if (buf.subarray(0, 3).toString('latin1') === 'ID3' || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)) return 'mp3';
    if (startsWith(buf, [0x50, 0x4b, 0x03, 0x04])) {
        // Office Open XML is a ZIP with [Content_Types].xml inside
        return buf.subarray(0, 4096).includes(Buffer.from('[Content_Types].xml')) || buf.includes(Buffer.from('[Content_Types].xml')) ? 'ooxml' : null;
    }
    if (startsWith(buf, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) return 'ole'; // legacy .doc/.xls
    if (looksLikeText(buf)) return 'text';
    return null;
};

/** clamd INSTREAM scan. Resolves 'clean', 'infected:<name>', or throws. */
export const clamScan = (buf: Buffer): Promise<string> =>
    new Promise((resolve, reject) => {
        const socket = net.createConnection({ host: process.env.CLAMAV_HOST!, port: Number(process.env.CLAMAV_PORT || 3310) });
        let reply = '';
        socket.setTimeout(30_000, () => socket.destroy(new Error('ClamAV timed out')));
        socket.on('error', reject);
        socket.on('data', (d) => (reply += d.toString()));
        socket.on('end', () => {
            const text = reply.replace(/\0/g, '').trim();
            if (/OK$/.test(text)) resolve('clean');
            else if (/FOUND$/.test(text)) resolve(`infected:${text.replace(/^stream:\s*/, '').replace(/\s*FOUND$/, '')}`);
            else reject(new Error(`ClamAV: ${text || 'no reply'}`));
        });
        socket.on('connect', () => {
            socket.write('zINSTREAM\0');
            for (let i = 0; i < buf.length; i += 64 * 1024) {
                const chunk = buf.subarray(i, i + 64 * 1024);
                const size = Buffer.alloc(4);
                size.writeUInt32BE(chunk.length, 0);
                socket.write(size);
                socket.write(chunk);
            }
            socket.end(Buffer.alloc(4));
        });
    });

let warnedNoScanner = false;

/** Check a buffer + name against the allowed kinds, then scan it. */
export const assertSafeFile = async (buf: Buffer, name: string, allowed: FileKind[]): Promise<FileKind> => {
    let kind = sniffKind(buf);
    const ext = String(name).split('.').pop()?.toLowerCase() || '';
    if (kind === 'text' && ext === 'csv') kind = 'csv';
    if (!kind || !allowed.includes(kind)) {
        throw new AppError(`This file's contents don't match an allowed type (${allowed.map((k) => EXTENSIONS[k].join('/')).join(', ')}).`, 400);
    }
    if (!EXTENSIONS[kind].includes(ext) && !(kind === 'text' && ext === 'csv')) {
        throw new AppError(`The file name ends in .${ext || '?'} but the file is ${EXTENSIONS[kind][0].toUpperCase()}. Rename it or upload the right file.`, 400);
    }
    if (process.env.CLAMAV_HOST) {
        let verdict: string;
        try {
            verdict = await clamScan(buf);
        } catch (e) {
            logger.error('Malware scan unavailable', { error: (e as Error).message });
            throw new AppError('We could not scan this file just now. Please try again in a few minutes.', 503);
        }
        if (verdict !== 'clean') {
            logger.warn('Upload blocked by malware scan', { name: String(name).slice(0, 80), verdict });
            throw new AppError('This file was blocked by the virus scanner.', 400);
        }
    } else if (process.env.NODE_ENV === 'production' && !warnedNoScanner) {
        warnedNoScanner = true;
        logger.warn('SECURITY: CLAMAV_HOST is not set — uploads are type-checked but not virus-scanned.');
    }
    return kind;
};

/** Express middleware to run after multer (memory storage). */
export const verifyUpload = (allowed: FileKind[]) => async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
        const files: Express.Multer.File[] = [
            ...((req as any).file ? [(req as any).file] : []),
            ...(Array.isArray((req as any).files) ? (req as any).files : []),
        ];
        for (const f of files) {
            if (!f.buffer) throw new AppError('Upload could not be read', 400);
            await assertSafeFile(f.buffer, f.originalname, allowed);
        }
        next();
    } catch (e) {
        next(e);
    }
};

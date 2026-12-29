// src/services/ForumService.ts
// Community forum shared by all churches on the platform.
//   • Anyone signed in can read, start threads, reply, vote "helpful" and report.
//   • Authors can edit/delete their own posts; the thread author can mark an answer.
//   • Moderators (PLATFORM_ADMIN_EMAILS) can pin, lock, remove and work the report queue.
//   • Bodies are stored and returned as plain text — the web app renders them as text,
//     never as HTML, so a post can't inject script.
//   • Light rate limits stop spam floods.
import { pool } from '@config/database';
import logger from '@config/logger';
import { AppError } from '@utils/AppError';
import { isPlatformAdmin } from '@config/platform';

export interface ForumUser {
    id: string;
    churchId?: string | null;
    email?: string | null;
}

const LIMITS = {
    titleMin: 5, titleMax: 160,
    bodyMin: 2, bodyMax: 10_000,
    threadsPerHour: 10,
    postsPerHour: 60,
    reportsPerHour: 20,
    pageSize: 20,
};

const SORTS: Record<string, string> = {
    latest: 't.is_pinned DESC, t.last_activity_at DESC',
    new: 't.is_pinned DESC, t.created_at DESC',
    top: 't.is_pinned DESC, t.vote_count DESC, t.reply_count DESC, t.last_activity_at DESC',
    unanswered: 't.is_pinned DESC, t.created_at DESC',
};

const clean = (v: unknown, max: number) =>
    String(v ?? '')
        .replace(/\r\n/g, '\n')
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
        .trim()
        .slice(0, max);

/** Public name: first name + last initial, plus the church — never email or phone. */
const AUTHOR_SQL = (alias: string, u: string, c: string) => `
    CASE WHEN ${u}.id IS NULL THEN 'Deleted user'
         ELSE trim(${u}.first_name || ' ' || COALESCE(left(${u}.last_name, 1) || '.', '')) END AS ${alias}_name,
    ${c}.name AS ${alias}_church,
    ${u}.profile_image_url AS ${alias}_avatar`;

export class ForumService {
    isModerator(user: ForumUser): boolean {
        return isPlatformAdmin(user.email);
    }

    private async rateLimit(sql: string, userId: string, max: number, what: string) {
        const { rows } = await pool.query(sql, [userId]);
        if (Number(rows[0]?.n || 0) >= max) {
            throw new AppError(`You've posted a lot of ${what} in the last hour — please wait a little and try again.`, 429);
        }
    }

    // ── Categories ──────────────────────────────────────────────────────────────
    async categories() {
        const { rows } = await pool.query(`
            SELECT c.id, c.slug, c.name, c.description, c.icon, c.moderators_only,
                   COUNT(t.id)::int AS thread_count,
                   COALESCE(SUM(t.reply_count), 0)::int AS reply_count,
                   MAX(t.last_activity_at) AS last_activity_at
              FROM forum_categories c
              LEFT JOIN forum_threads t ON t.category_id = c.id AND t.deleted_at IS NULL
             GROUP BY c.id
             ORDER BY c.sort_order, c.name`);
        return rows;
    }

    // ── Threads ─────────────────────────────────────────────────────────────────
    async listThreads(user: ForumUser, opts: { category?: string; q?: string; sort?: string; page?: number; mine?: boolean }) {
        const where: string[] = ['t.deleted_at IS NULL'];
        const params: any[] = [user.id];
        if (opts.category) {
            params.push(opts.category);
            where.push(`c.slug = $${params.length}`);
        }
        if (opts.q && opts.q.trim()) {
            params.push(`%${opts.q.trim().slice(0, 100).replace(/[%_\\]/g, (m) => '\\' + m)}%`);
            where.push(`(t.title ILIKE $${params.length} OR t.body ILIKE $${params.length})`);
        }
        if (opts.sort === 'unanswered') where.push('t.reply_count = 0 AND t.solved_post_id IS NULL');
        if (opts.mine) where.push('t.author_id = $1');

        const page = Math.max(1, Math.min(500, Number(opts.page) || 1));
        const order = SORTS[opts.sort || 'latest'] || SORTS.latest;
        const whereSql = where.join(' AND ');

        const [{ rows }, { rows: total }] = await Promise.all([
            pool.query(
                `SELECT t.id, t.title, left(t.body, 220) AS excerpt, t.is_pinned, t.is_locked,
                        (t.solved_post_id IS NOT NULL) AS is_solved,
                        t.reply_count, t.vote_count, t.view_count, t.last_activity_at, t.created_at,
                        c.slug AS category_slug, c.name AS category_name,
                        (t.author_id = $1) AS is_mine,
                        EXISTS (SELECT 1 FROM forum_votes v WHERE v.target_type = 'thread' AND v.target_id = t.id AND v.user_id = $1) AS has_voted,
                        ${AUTHOR_SQL('author', 'u', 'ch')}
                   FROM forum_threads t
                   JOIN forum_categories c ON c.id = t.category_id
                   LEFT JOIN users u ON u.id = t.author_id
                   LEFT JOIN churches ch ON ch.id = t.church_id
                  WHERE ${whereSql}
                  ORDER BY ${order}
                  LIMIT ${LIMITS.pageSize} OFFSET ${(page - 1) * LIMITS.pageSize}`,
                params
            ),
            pool.query(
                `SELECT COUNT(*)::int AS n FROM forum_threads t JOIN forum_categories c ON c.id = t.category_id WHERE $1::uuid IS NOT NULL AND ${whereSql}`,
                params
            ),
        ]);
        return { threads: rows, total: total[0].n, page, pageSize: LIMITS.pageSize };
    }

    async createThread(user: ForumUser, input: { categorySlug?: string; title?: string; body?: string }) {
        const title = clean(input.title, LIMITS.titleMax).replace(/\s+/g, ' ');
        const body = clean(input.body, LIMITS.bodyMax);
        if (title.length < LIMITS.titleMin) throw new AppError(`Give your post a title of at least ${LIMITS.titleMin} characters`, 400);
        if (body.length < 10) throw new AppError('Add a little more detail (at least 10 characters)', 400);

        const { rows: cats } = await pool.query(`SELECT id, moderators_only FROM forum_categories WHERE slug = $1`, [input.categorySlug || 'general']);
        if (!cats[0]) throw new AppError('Choose a category', 400);
        if (cats[0].moderators_only && !this.isModerator(user)) throw new AppError('Only the ChurchOS team can post in this category', 403);

        if (!this.isModerator(user)) {
            await this.rateLimit(
                `SELECT COUNT(*) AS n FROM forum_threads WHERE author_id = $1 AND created_at > NOW() - INTERVAL '1 hour'`,
                user.id, LIMITS.threadsPerHour, 'topics'
            );
        }

        const { rows } = await pool.query(
            `INSERT INTO forum_threads (category_id, author_id, church_id, title, body)
             VALUES ($1, $2, $3, $4, $5) RETURNING id`,
            [cats[0].id, user.id, user.churchId || null, title, body]
        );
        return this.getThread(user, rows[0].id, false);
    }

    async getThread(user: ForumUser, threadId: string, countView = true) {
        if (countView) {
            await pool.query(`UPDATE forum_threads SET view_count = view_count + 1 WHERE id = $1 AND deleted_at IS NULL`, [threadId]);
        }
        const { rows } = await pool.query(
            `SELECT t.id, t.title, t.body, t.is_pinned, t.is_locked, t.solved_post_id,
                    t.reply_count, t.vote_count, t.view_count, t.last_activity_at, t.created_at, t.edited_at,
                    c.slug AS category_slug, c.name AS category_name,
                    (t.author_id = $2) AS is_mine,
                    EXISTS (SELECT 1 FROM forum_votes v WHERE v.target_type = 'thread' AND v.target_id = t.id AND v.user_id = $2) AS has_voted,
                    ${AUTHOR_SQL('author', 'u', 'ch')}
               FROM forum_threads t
               JOIN forum_categories c ON c.id = t.category_id
               LEFT JOIN users u ON u.id = t.author_id
               LEFT JOIN churches ch ON ch.id = t.church_id
              WHERE t.id = $1 AND t.deleted_at IS NULL`,
            [threadId, user.id]
        );
        if (!rows[0]) throw new AppError('This topic was not found or has been removed', 404);

        const { rows: posts } = await pool.query(
            `SELECT p.id, p.body, p.vote_count, p.created_at, p.edited_at,
                    (p.deleted_at IS NOT NULL) AS is_removed,
                    (p.author_id = $2) AS is_mine,
                    EXISTS (SELECT 1 FROM forum_votes v WHERE v.target_type = 'post' AND v.target_id = p.id AND v.user_id = $2) AS has_voted,
                    ${AUTHOR_SQL('author', 'u', 'ch')}
               FROM forum_posts p
               LEFT JOIN users u ON u.id = p.author_id
               LEFT JOIN churches ch ON ch.id = p.church_id
              WHERE p.thread_id = $1
              ORDER BY p.created_at`,
            [threadId, user.id]
        );
        // Removed replies keep their place in the conversation but lose their content
        const safePosts = posts.map((p) => (p.is_removed ? { ...p, body: '', author_name: '', author_church: null, author_avatar: null } : p));
        return { thread: rows[0], posts: safePosts, canModerate: this.isModerator(user) };
    }

    private async loadThreadForWrite(threadId: string) {
        const { rows } = await pool.query(
            `SELECT id, author_id, title, is_locked, solved_post_id FROM forum_threads WHERE id = $1 AND deleted_at IS NULL`,
            [threadId]
        );
        if (!rows[0]) throw new AppError('This topic was not found or has been removed', 404);
        return rows[0];
    }

    async updateThread(user: ForumUser, threadId: string, input: { title?: string; body?: string }) {
        const t = await this.loadThreadForWrite(threadId);
        if (t.author_id !== user.id && !this.isModerator(user)) throw new AppError('You can only edit your own posts', 403);
        const title = input.title !== undefined ? clean(input.title, LIMITS.titleMax).replace(/\s+/g, ' ') : undefined;
        const body = input.body !== undefined ? clean(input.body, LIMITS.bodyMax) : undefined;
        if (title !== undefined && title.length < LIMITS.titleMin) throw new AppError(`The title needs at least ${LIMITS.titleMin} characters`, 400);
        if (body !== undefined && body.length < 10) throw new AppError('Add a little more detail (at least 10 characters)', 400);
        await pool.query(
            `UPDATE forum_threads SET title = COALESCE($2, title), body = COALESCE($3, body), edited_at = NOW() WHERE id = $1`,
            [threadId, title ?? null, body ?? null]
        );
        return this.getThread(user, threadId, false);
    }

    async deleteThread(user: ForumUser, threadId: string) {
        const t = await this.loadThreadForWrite(threadId);
        if (t.author_id !== user.id && !this.isModerator(user)) throw new AppError('You can only delete your own posts', 403);
        await pool.query(`UPDATE forum_threads SET deleted_at = NOW() WHERE id = $1`, [threadId]);
        await pool.query(
            `UPDATE forum_reports SET status = 'removed', resolved_by = $2, resolved_at = NOW()
              WHERE target_type = 'thread' AND target_id = $1 AND status = 'open'`,
            [threadId, user.id]
        );
        return { deleted: true };
    }

    async moderateThread(user: ForumUser, threadId: string, input: { isPinned?: boolean; isLocked?: boolean; categorySlug?: string }) {
        if (!this.isModerator(user)) throw new AppError('Only moderators can do that', 403);
        await this.loadThreadForWrite(threadId);
        let categoryId: string | null = null;
        if (input.categorySlug) {
            const { rows } = await pool.query(`SELECT id FROM forum_categories WHERE slug = $1`, [input.categorySlug]);
            if (!rows[0]) throw new AppError('Unknown category', 400);
            categoryId = rows[0].id;
        }
        await pool.query(
            `UPDATE forum_threads
                SET is_pinned = COALESCE($2, is_pinned),
                    is_locked = COALESCE($3, is_locked),
                    category_id = COALESCE($4, category_id)
              WHERE id = $1`,
            [threadId, typeof input.isPinned === 'boolean' ? input.isPinned : null,
             typeof input.isLocked === 'boolean' ? input.isLocked : null, categoryId]
        );
        return this.getThread(user, threadId, false);
    }

    // ── Replies ─────────────────────────────────────────────────────────────────
    async reply(user: ForumUser, threadId: string, input: { body?: string }) {
        const t = await this.loadThreadForWrite(threadId);
        if (t.is_locked && !this.isModerator(user)) throw new AppError('This topic is locked — new replies are closed', 403);
        const body = clean(input.body, LIMITS.bodyMax);
        if (body.length < LIMITS.bodyMin) throw new AppError('Write a reply first', 400);
        if (!this.isModerator(user)) {
            await this.rateLimit(
                `SELECT COUNT(*) AS n FROM forum_posts WHERE author_id = $1 AND created_at > NOW() - INTERVAL '1 hour'`,
                user.id, LIMITS.postsPerHour, 'replies'
            );
        }

        const client = await pool.connect();
        let postId: string;
        try {
            await client.query('BEGIN');
            const { rows } = await client.query(
                `INSERT INTO forum_posts (thread_id, author_id, church_id, body) VALUES ($1, $2, $3, $4) RETURNING id`,
                [threadId, user.id, user.churchId || null, body]
            );
            postId = rows[0].id;
            await client.query(
                `UPDATE forum_threads SET reply_count = reply_count + 1, last_activity_at = NOW() WHERE id = $1`,
                [threadId]
            );
            await client.query('COMMIT');
        } catch (e) {
            await client.query('ROLLBACK');
            throw e;
        } finally {
            client.release();
        }

        // Tell the topic author (and earlier repliers) — never the person who just replied
        this.notifyReply(user, threadId, t.title).catch((e) => logger.warn('Forum reply notification failed', { error: (e as Error).message }));
        return { id: postId };
    }

    private async notifyReply(user: ForumUser, threadId: string, title: string) {
        const { rows: who } = await pool.query(`SELECT trim(first_name || ' ' || left(COALESCE(last_name, ''), 1)) AS name FROM users WHERE id = $1`, [user.id]);
        const actor = who[0]?.name || 'Someone';
        const { rows: recipients } = await pool.query(
            `SELECT DISTINCT u.id, u.church_id
               FROM users u
              WHERE u.id <> $2 AND u.is_active = true AND u.id IN (
                    SELECT author_id FROM forum_threads WHERE id = $1
                    UNION
                    SELECT author_id FROM forum_posts WHERE thread_id = $1 AND deleted_at IS NULL)
              LIMIT 50`,
            [threadId, user.id]
        );
        for (const r of recipients) {
            await pool.query(
                `INSERT INTO notifications (church_id, user_id, type, title, message, action_type, action_url, entity_type, entity_id)
                 VALUES ($1, $2, 'forum_reply', $3, $4, 'navigate', $5, 'forum_thread', $6)`,
                [r.church_id, r.id, 'New reply in the community', `${actor} replied to “${title.slice(0, 80)}”`,
                 `/help/community/${threadId}`, threadId]
            );
        }
    }

    private async loadPostForWrite(postId: string) {
        const { rows } = await pool.query(
            `SELECT p.id, p.thread_id, p.author_id, t.is_locked, t.solved_post_id
               FROM forum_posts p JOIN forum_threads t ON t.id = p.thread_id
              WHERE p.id = $1 AND p.deleted_at IS NULL AND t.deleted_at IS NULL`,
            [postId]
        );
        if (!rows[0]) throw new AppError('This reply was not found or has been removed', 404);
        return rows[0];
    }

    async updatePost(user: ForumUser, postId: string, input: { body?: string }) {
        const p = await this.loadPostForWrite(postId);
        if (p.author_id !== user.id && !this.isModerator(user)) throw new AppError('You can only edit your own replies', 403);
        const body = clean(input.body, LIMITS.bodyMax);
        if (body.length < LIMITS.bodyMin) throw new AppError('A reply cannot be empty', 400);
        await pool.query(`UPDATE forum_posts SET body = $2, edited_at = NOW() WHERE id = $1`, [postId, body]);
        return { id: postId, threadId: p.thread_id };
    }

    async deletePost(user: ForumUser, postId: string) {
        const p = await this.loadPostForWrite(postId);
        if (p.author_id !== user.id && !this.isModerator(user)) throw new AppError('You can only delete your own replies', 403);
        await this.removePost(postId, p.thread_id, p.solved_post_id === postId, user.id);
        return { deleted: true, threadId: p.thread_id };
    }

    private async removePost(postId: string, threadId: string, wasAnswer: boolean, by: string) {
        await pool.query(`UPDATE forum_posts SET deleted_at = NOW() WHERE id = $1 AND deleted_at IS NULL`, [postId]);
        await pool.query(
            `UPDATE forum_threads SET reply_count = GREATEST(reply_count - 1, 0)${wasAnswer ? ', solved_post_id = NULL' : ''} WHERE id = $1`,
            [threadId]
        );
        await pool.query(
            `UPDATE forum_reports SET status = 'removed', resolved_by = $2, resolved_at = NOW()
              WHERE target_type = 'post' AND target_id = $1 AND status = 'open'`,
            [postId, by]
        );
    }

    /** Thread author (or a moderator) marks a reply as the answer; pass null to clear it. */
    async markAnswer(user: ForumUser, threadId: string, postId: string | null) {
        const t = await this.loadThreadForWrite(threadId);
        if (t.author_id !== user.id && !this.isModerator(user)) throw new AppError('Only the person who asked can mark the answer', 403);
        if (postId) {
            const { rows } = await pool.query(
                `SELECT 1 FROM forum_posts WHERE id = $1 AND thread_id = $2 AND deleted_at IS NULL`, [postId, threadId]
            );
            if (!rows[0]) throw new AppError('That reply is not part of this topic', 400);
        }
        await pool.query(`UPDATE forum_threads SET solved_post_id = $2 WHERE id = $1`, [threadId, postId]);
        return this.getThread(user, threadId, false);
    }

    // ── Votes ───────────────────────────────────────────────────────────────────
    /** Toggle a "helpful" vote. Returns the new state and count. */
    async toggleVote(user: ForumUser, targetType: 'thread' | 'post', targetId: string) {
        const table = targetType === 'thread' ? 'forum_threads' : 'forum_posts';
        const { rows: exists } = await pool.query(`SELECT author_id FROM ${table} WHERE id = $1 AND deleted_at IS NULL`, [targetId]);
        if (!exists[0]) throw new AppError('Not found', 404);
        if (exists[0].author_id === user.id) throw new AppError("You can't vote on your own post", 400);

        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const del = await client.query(
                `DELETE FROM forum_votes WHERE target_type = $1 AND target_id = $2 AND user_id = $3`,
                [targetType, targetId, user.id]
            );
            let voted = false;
            if (!del.rowCount) {
                await client.query(
                    `INSERT INTO forum_votes (target_type, target_id, user_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
                    [targetType, targetId, user.id]
                );
                voted = true;
            }
            const { rows } = await client.query(
                `UPDATE ${table} SET vote_count = (SELECT COUNT(*) FROM forum_votes WHERE target_type = $1 AND target_id = $2)
                  WHERE id = $2 RETURNING vote_count`,
                [targetType, targetId]
            );
            await client.query('COMMIT');
            return { voted, voteCount: rows[0].vote_count };
        } catch (e) {
            await client.query('ROLLBACK');
            throw e;
        } finally {
            client.release();
        }
    }

    // ── Reports & moderation queue ───────────────────────────────────────────────
    async report(user: ForumUser, input: { targetType?: string; targetId?: string; reason?: string }) {
        const targetType = input.targetType === 'thread' ? 'thread' : input.targetType === 'post' ? 'post' : null;
        if (!targetType || !input.targetId) throw new AppError('What are you reporting?', 400);
        const reason = clean(input.reason, 500);
        if (reason.length < 3) throw new AppError('Tell us briefly what is wrong', 400);
        const table = targetType === 'thread' ? 'forum_threads' : 'forum_posts';
        const { rows } = await pool.query(`SELECT 1 FROM ${table} WHERE id = $1 AND deleted_at IS NULL`, [input.targetId]);
        if (!rows[0]) throw new AppError('Not found', 404);
        await this.rateLimit(
            `SELECT COUNT(*) AS n FROM forum_reports WHERE reporter_id = $1 AND created_at > NOW() - INTERVAL '1 hour'`,
            user.id, LIMITS.reportsPerHour, 'reports'
        );
        await pool.query(
            `INSERT INTO forum_reports (target_type, target_id, reporter_id, reason) VALUES ($1, $2, $3, $4)
             ON CONFLICT DO NOTHING`,
            [targetType, input.targetId, user.id, reason]
        );
        return { reported: true };
    }

    async reportQueue(user: ForumUser) {
        if (!this.isModerator(user)) throw new AppError('Only moderators can do that', 403);
        const { rows } = await pool.query(`
            SELECT r.id, r.target_type, r.target_id, r.reason, r.created_at,
                   trim(ru.first_name || ' ' || left(COALESCE(ru.last_name, ''), 1)) AS reporter_name,
                   COALESCE(t.title, pt.title) AS thread_title,
                   COALESCE(t.id, pt.id) AS thread_id,
                   left(COALESCE(t.body, p.body), 300) AS excerpt,
                   (SELECT COUNT(*)::int FROM forum_reports r2
                     WHERE r2.target_type = r.target_type AND r2.target_id = r.target_id AND r2.status = 'open') AS report_count
              FROM forum_reports r
              LEFT JOIN users ru ON ru.id = r.reporter_id
              LEFT JOIN forum_threads t ON r.target_type = 'thread' AND t.id = r.target_id
              LEFT JOIN forum_posts p ON r.target_type = 'post' AND p.id = r.target_id
              LEFT JOIN forum_threads pt ON pt.id = p.thread_id
             WHERE r.status = 'open'
             ORDER BY r.created_at
             LIMIT 100`);
        return rows;
    }

    async resolveReport(user: ForumUser, reportId: string, action: 'dismiss' | 'remove') {
        if (!this.isModerator(user)) throw new AppError('Only moderators can do that', 403);
        const { rows } = await pool.query(`SELECT * FROM forum_reports WHERE id = $1 AND status = 'open'`, [reportId]);
        const r = rows[0];
        if (!r) throw new AppError('This report has already been handled', 404);
        if (action === 'remove') {
            if (r.target_type === 'thread') {
                await pool.query(`UPDATE forum_threads SET deleted_at = NOW() WHERE id = $1 AND deleted_at IS NULL`, [r.target_id]);
            } else {
                const { rows: p } = await pool.query(
                    `SELECT p.thread_id, (t.solved_post_id = p.id) AS was_answer
                       FROM forum_posts p JOIN forum_threads t ON t.id = p.thread_id
                      WHERE p.id = $1 AND p.deleted_at IS NULL`,
                    [r.target_id]
                );
                if (p[0]) await this.removePost(r.target_id, p[0].thread_id, !!p[0].was_answer, user.id);
            }
        }
        // Close every open report about the same thing in one go
        await pool.query(
            `UPDATE forum_reports SET status = $3, resolved_by = $4, resolved_at = NOW()
              WHERE target_type = $1 AND target_id = $2 AND status = 'open'`,
            [r.target_type, r.target_id, action === 'remove' ? 'removed' : 'dismissed', user.id]
        );
        return { resolved: true };
    }

    async stats() {
        const { rows } = await pool.query(`
            SELECT (SELECT COUNT(*)::int FROM forum_threads WHERE deleted_at IS NULL) AS threads,
                   (SELECT COUNT(*)::int FROM forum_posts WHERE deleted_at IS NULL) AS replies,
                   (SELECT COUNT(DISTINCT church_id)::int FROM forum_threads WHERE deleted_at IS NULL) AS churches,
                   (SELECT COUNT(*)::int FROM forum_threads WHERE deleted_at IS NULL AND solved_post_id IS NOT NULL) AS solved`);
        return rows[0];
    }
}

export const forumService = new ForumService();

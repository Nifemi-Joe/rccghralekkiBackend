// src/services/ministry/ClassService.ts
// Classes with progress tracking: Baptismal class, School of Disciples,
// Workers-in-Training, Bible College. Class lists, lesson attendance, tests,
// and — when the class is completed — automatic results, certificates
// (with QR verification) and, where the class says so, promotion to "worker".
import { pool } from '@config/database';
import { AppError } from '@utils/AppError';
import { Actor, can, num, requireCan, requiredText, text } from '@utils/routeHelpers';
import { notifyUser } from '@services/Notify';
import { logAction, oneOf, optionalMember, requireMember, tx, userForMember } from './common';
import { records } from './RecordsService';

const KINDS = ['baptismal', 'discipleship', 'workers_training', 'bible_college', 'membership', 'other'] as const;
export const CLASS_KIND_LABEL: Record<string, string> = { baptismal: 'Baptismal class', discipleship: 'School of Disciples', workers_training: 'Workers-in-Training', bible_college: 'Bible College', membership: 'Membership class', other: 'Class' };

class ClassService {
    private async canTeach(a: Actor, classId: string) {
        if (await can(a, 'classes', 'edit')) return true;
        const { rowCount } = await pool.query(`SELECT 1 FROM ministry_classes WHERE id = $1 AND facilitator_user_id = $2`, [classId, a.id]);
        return !!rowCount;
    }

    private async requireTeach(a: Actor, classId: string) {
        if (!(await this.canTeach(a, classId))) throw new AppError('Only the facilitator or a classes administrator can do this', 403);
    }

    async list(a: Actor) {
        const me = await optionalMember(a);
        const admin = await can(a, 'classes', 'view');
        const { rows } = await pool.query(
            `SELECT c.*, (SELECT COUNT(*)::int FROM class_enrollments e WHERE e.class_id = c.id AND e.status <> 'withdrawn') AS enrolled,
                    (SELECT COUNT(*)::int FROM class_lessons l WHERE l.class_id = c.id) AS lessons,
                    (SELECT e.status FROM class_enrollments e WHERE e.class_id = c.id AND e.member_id = $2) AS my_status,
                    (c.facilitator_user_id = $3) AS i_teach
               FROM ministry_classes c WHERE c.church_id = $1 AND c.status <> 'archived'
                AND ($4::boolean OR c.status IN ('open', 'running', 'completed') AND (c.self_enroll OR EXISTS (SELECT 1 FROM class_enrollments e WHERE e.class_id = c.id AND e.member_id = $2)) OR c.facilitator_user_id = $3)
              ORDER BY CASE c.status WHEN 'running' THEN 0 WHEN 'open' THEN 1 WHEN 'draft' THEN 2 ELSE 3 END, c.start_date DESC NULLS LAST`,
            [a.churchId, me, a.id, admin]
        );
        return { classes: rows.map((r) => ({ ...r, kindLabel: CLASS_KIND_LABEL[r.kind] })), canCreate: await can(a, 'classes', 'create') };
    }

    async save(a: Actor, body: any, id?: string) {
        if (id) await this.requireTeach(a, id);
        else await requireCan(a, 'classes', 'create');
        const vals = [
            requiredText(body.name, 150, 'Class name'), oneOf(body.kind, KINDS, 'Kind', 'other'), text(body.description, 4000), body.facilitatorUserId || null, text(body.facilitatorName, 150),
            body.startDate || null, body.endDate || null, text(body.schedule, 150), text(body.location, 150),
            num(body.passMark ?? 50, 0, 100, 'Pass mark'), num(body.minAttendance ?? 75, 0, 100, 'Minimum attendance'),
            body.issueCertificate !== false, body.promoteToWorker === true, body.selfEnroll !== false, oneOf(body.status, ['draft', 'open', 'running', 'completed', 'archived'] as const, 'Status', 'open'),
        ];
        if (id) {
            const { rows } = await pool.query(
                `UPDATE ministry_classes SET name=$1, kind=$2, description=$3, facilitator_user_id=$4, facilitator_name=$5, start_date=$6, end_date=$7, schedule=$8, location=$9,
                        pass_mark=$10, min_attendance=$11, issue_certificate=$12, promote_to_worker=$13, self_enroll=$14, status=$15, updated_at=NOW() WHERE id=$16 AND church_id=$17 RETURNING *`,
                [...vals, id, a.churchId]
            );
            return rows[0];
        }
        const { rows } = await pool.query(
            `INSERT INTO ministry_classes (name, kind, description, facilitator_user_id, facilitator_name, start_date, end_date, schedule, location, pass_mark, min_attendance,
                                           issue_certificate, promote_to_worker, self_enroll, status, church_id, created_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING *`,
            [...vals, a.churchId, a.id]
        );
        // Starter lessons and a final test for well-known classes
        const lessons = Array.isArray(body.lessons) ? body.lessons.slice(0, 60) : [];
        for (let i = 0; i < lessons.length; i++) await pool.query(`INSERT INTO class_lessons (class_id, title, lesson_date, sort_order) VALUES ($1, $2, $3, $4)`, [rows[0].id, text(lessons[i]?.title ?? lessons[i], 200) || `Lesson ${i + 1}`, lessons[i]?.date || null, i]);
        if (body.addFinalTest !== false) await pool.query(`INSERT INTO class_assessments (class_id, title, max_score, weight) VALUES ($1, 'Final test', 100, 1)`, [rows[0].id]);
        await logAction(a, 'create', 'class', rows[0].id, `Created class ${rows[0].name}`);
        return rows[0];
    }

    async get(a: Actor, id: string) {
        const { rows } = await pool.query(`SELECT * FROM ministry_classes WHERE id = $1 AND church_id = $2`, [id, a.churchId]);
        const c = rows[0];
        if (!c) throw new AppError('Class not found', 404);
        const teach = await this.canTeach(a, id);
        const me = await optionalMember(a);
        const { rows: lessons } = await pool.query(`SELECT * FROM class_lessons WHERE class_id = $1 ORDER BY sort_order, lesson_date NULLS LAST`, [id]);
        const { rows: tests } = await pool.query(`SELECT * FROM class_assessments WHERE class_id = $1 ORDER BY sort_order, title`, [id]);
        const { rows: students } = await pool.query(
            `SELECT e.*, m.first_name, m.last_name, m.phone, m.profile_image_url, m.is_worker,
                    (SELECT COUNT(*)::int FROM class_attendance ca WHERE ca.enrollment_id = e.id AND ca.present) AS present,
                    COALESCE((SELECT json_object_agg(ca.lesson_id, ca.present) FROM class_attendance ca WHERE ca.enrollment_id = e.id), '{}') AS attendance,
                    COALESCE((SELECT json_object_agg(cs.assessment_id, cs.score) FROM class_scores cs WHERE cs.enrollment_id = e.id), '{}') AS scores
               FROM class_enrollments e JOIN members m ON m.id = e.member_id
              WHERE e.class_id = $1 AND ($2::boolean OR e.member_id = $3) ORDER BY m.first_name, m.last_name`,
            [id, teach, me]
        );
        return { class: { ...c, kindLabel: CLASS_KIND_LABEL[c.kind] }, lessons, tests, students, canTeach: teach, me: students.find((s) => s.member_id === me) || null };
    }

    async enroll(a: Actor, id: string, body: any) {
        const { rows } = await pool.query(`SELECT * FROM ministry_classes WHERE id = $1 AND church_id = $2`, [id, a.churchId]);
        const c = rows[0];
        if (!c) throw new AppError('Class not found', 404);
        let memberIds: string[];
        if (Array.isArray(body.memberIds) && body.memberIds.length) {
            await this.requireTeach(a, id);
            memberIds = body.memberIds.slice(0, 300);
        } else {
            if (!c.self_enroll || !['open', 'running'].includes(c.status)) throw new AppError('This class is not taking sign-ups right now', 409);
            memberIds = [await requireMember(a)];
        }
        let n = 0;
        for (const m of memberIds) {
            const { rowCount } = await pool.query(
                `INSERT INTO class_enrollments (class_id, church_id, member_id) SELECT $1, $2, id FROM members WHERE id = $3 AND church_id = $2
                 ON CONFLICT (class_id, member_id) DO UPDATE SET status = 'enrolled' WHERE class_enrollments.status = 'withdrawn'`,
                [id, a.churchId, m]
            );
            n += rowCount || 0;
        }
        return { enrolled: n };
    }

    async withdraw(a: Actor, id: string, enrollmentId: string) {
        const { rows } = await pool.query(`SELECT e.*, m.id AS mid FROM class_enrollments e JOIN members m ON m.id = e.member_id WHERE e.id = $1 AND e.class_id = $2`, [enrollmentId, id]);
        if (!rows[0]) throw new AppError('Enrolment not found', 404);
        if (!(await this.canTeach(a, id)) && rows[0].member_id !== (await optionalMember(a))) throw new AppError('Enrolment not found', 404);
        await pool.query(`UPDATE class_enrollments SET status = 'withdrawn' WHERE id = $1`, [enrollmentId]);
        return { ok: true };
    }

    async saveLesson(a: Actor, classId: string, body: any, lessonId?: string) {
        await this.requireTeach(a, classId);
        if (lessonId) {
            await pool.query(`UPDATE class_lessons SET title = $1, lesson_date = $2, summary = $3 WHERE id = $4 AND class_id = $5`, [requiredText(body.title, 200, 'Title'), body.lessonDate || null, text(body.summary, 2000), lessonId, classId]);
        } else {
            const { rows } = await pool.query(`SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM class_lessons WHERE class_id = $1`, [classId]);
            await pool.query(`INSERT INTO class_lessons (class_id, title, lesson_date, summary, sort_order) VALUES ($1, $2, $3, $4, $5)`, [classId, requiredText(body.title, 200, 'Title'), body.lessonDate || null, text(body.summary, 2000), rows[0].n]);
        }
        return this.get(a, classId);
    }

    async deleteLesson(a: Actor, classId: string, lessonId: string) {
        await this.requireTeach(a, classId);
        await pool.query(`DELETE FROM class_lessons WHERE id = $1 AND class_id = $2`, [lessonId, classId]);
        return this.get(a, classId);
    }

    async saveTest(a: Actor, classId: string, body: any, testId?: string) {
        await this.requireTeach(a, classId);
        const vals = [requiredText(body.title, 150, 'Title'), num(body.maxScore ?? 100, 1, 1000, 'Maximum score'), num(body.weight ?? 1, 1, 100, 'Weight')];
        if (testId) await pool.query(`UPDATE class_assessments SET title = $1, max_score = $2, weight = $3 WHERE id = $4 AND class_id = $5`, [...vals, testId, classId]);
        else await pool.query(`INSERT INTO class_assessments (title, max_score, weight, class_id) VALUES ($1, $2, $3, $4)`, [...vals, classId]);
        return this.get(a, classId);
    }

    /** Register for a lesson: { lessonId, present: { enrollmentId: true|false } } */
    async markAttendance(a: Actor, classId: string, body: any) {
        await this.requireTeach(a, classId);
        const { rows } = await pool.query(`SELECT id FROM class_lessons WHERE id = $1 AND class_id = $2`, [body.lessonId, classId]);
        if (!rows[0]) throw new AppError('Lesson not found', 404);
        const marks = body.present && typeof body.present === 'object' ? Object.entries(body.present).slice(0, 500) : [];
        for (const [enrollmentId, present] of marks) {
            await pool.query(
                `INSERT INTO class_attendance (lesson_id, enrollment_id, present) SELECT $1, e.id, $3 FROM class_enrollments e WHERE e.id = $2 AND e.class_id = $4
                 ON CONFLICT (lesson_id, enrollment_id) DO UPDATE SET present = EXCLUDED.present, marked_at = NOW()`,
                [body.lessonId, enrollmentId, !!present, classId]
            );
        }
        return this.get(a, classId);
    }

    /** Scores: { assessmentId, scores: { enrollmentId: number } } */
    async saveScores(a: Actor, classId: string, body: any) {
        await this.requireTeach(a, classId);
        const { rows } = await pool.query(`SELECT * FROM class_assessments WHERE id = $1 AND class_id = $2`, [body.assessmentId, classId]);
        if (!rows[0]) throw new AppError('Test not found', 404);
        for (const [enrollmentId, raw] of Object.entries(body.scores || {}).slice(0, 500)) {
            if (raw === '' || raw === null) {
                await pool.query(`DELETE FROM class_scores WHERE assessment_id = $1 AND enrollment_id = $2`, [body.assessmentId, enrollmentId]);
                continue;
            }
            const score = num(raw, 0, rows[0].max_score, 'Score');
            await pool.query(
                `INSERT INTO class_scores (assessment_id, enrollment_id, score) SELECT $1, e.id, $3 FROM class_enrollments e WHERE e.id = $2 AND e.class_id = $4
                 ON CONFLICT (assessment_id, enrollment_id) DO UPDATE SET score = EXCLUDED.score`,
                [body.assessmentId, enrollmentId, score, classId]
            );
        }
        return this.get(a, classId);
    }

    /** Works out every student's result; passers get a certificate and (optionally) become workers. */
    async complete(a: Actor, classId: string) {
        await this.requireTeach(a, classId);
        const data = await this.get(a, classId);
        const c = data.class;
        const lessonCount = data.lessons.length;
        const out = { passed: 0, failed: 0, certificates: 0, promoted: 0 };
        await tx(async (db) => {
            for (const s of data.students.filter((x: any) => x.status !== 'withdrawn')) {
                const attendanceRate = lessonCount ? (Number(s.present) / lessonCount) * 100 : 100;
                let weighted = 0;
                let weights = 0;
                for (const t of data.tests) {
                    const v = s.scores?.[t.id];
                    weights += t.weight;
                    weighted += v === undefined || v === null ? 0 : (Number(v) / t.max_score) * 100 * t.weight;
                }
                const score = weights ? weighted / weights : 100;
                const passed = score >= c.pass_mark && attendanceRate >= c.min_attendance;
                let recordId = s.record_id;
                if (passed && c.issue_certificate && !recordId) {
                    const rec = await records.create(a, {
                        recordType: 'class_completion', eventDate: (c.end_date ? new Date(c.end_date) : new Date()).toISOString().slice(0, 10), memberId: s.member_id,
                        primaryName: `${s.first_name} ${s.last_name}`, title: c.name, officiant: c.facilitator_name || null,
                        details: { className: c.name, grade: score >= 70 ? 'Distinction' : score >= 60 ? 'Credit' : 'Pass' }, classEnrollmentId: s.id,
                    }, { skipPermission: true, db });
                    recordId = rec.id;
                    out.certificates++;
                }
                await db.query(
                    `UPDATE class_enrollments SET status = $1, final_score = $2, attendance_rate = $3, completed_at = NOW(), record_id = $4 WHERE id = $5`,
                    [passed ? 'passed' : 'failed', Math.round(score * 100) / 100, Math.round(attendanceRate * 100) / 100, recordId, s.id]
                );
                if (passed && c.promote_to_worker && !s.is_worker) {
                    await db.query(`UPDATE members SET is_worker = true, worker_since = COALESCE(worker_since, CURRENT_DATE), updated_at = NOW() WHERE id = $1`, [s.member_id]);
                    out.promoted++;
                }
                if (passed) out.passed++; else out.failed++;
            }
            await db.query(`UPDATE ministry_classes SET status = 'completed', updated_at = NOW() WHERE id = $1`, [classId]);
        });
        for (const s of (await this.get(a, classId)).students) {
            const uid = await userForMember(s.member_id);
            if (uid && s.status === 'passed') await notifyUser(a.churchId, uid, `Congratulations — ${c.name}`, `You have completed ${c.name}${c.issue_certificate ? '. Your certificate is ready in the app' : ''}${c.promote_to_worker ? ' and you are now a worker in the church' : ''}. Well done!`, { actionUrl: '/classes' });
        }
        await logAction(a, 'update', 'class', classId, `Completed class: ${out.passed} passed, ${out.failed} not yet`, out);
        return out;
    }

    async mine(a: Actor) {
        const me = await optionalMember(a);
        if (!me) return [];
        const { rows } = await pool.query(
            `SELECT e.id, e.status, e.final_score, e.attendance_rate, e.record_id, c.id AS class_id, c.name, c.kind, c.schedule, c.start_date, c.end_date,
                    (SELECT COUNT(*)::int FROM class_lessons l WHERE l.class_id = c.id) AS lessons,
                    (SELECT COUNT(*)::int FROM class_attendance ca WHERE ca.enrollment_id = e.id AND ca.present) AS present,
                    r.verify_token
               FROM class_enrollments e JOIN ministry_classes c ON c.id = e.class_id LEFT JOIN church_records r ON r.id = e.record_id
              WHERE e.member_id = $1 AND e.status <> 'withdrawn' ORDER BY e.enrolled_at DESC`,
            [me]
        );
        return rows.map((r) => ({ ...r, kindLabel: CLASS_KIND_LABEL[r.kind] }));
    }
}

export const classes = new ClassService();

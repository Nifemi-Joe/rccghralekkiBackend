import { PASSWORD_POLICY } from '@config/security';
import { sessionService } from '@services/SessionService';
import bcrypt from 'bcryptjs';
import jwt, { SignOptions } from 'jsonwebtoken';
import crypto from 'crypto';
import { UserRepository } from '@repositories/UserRepository';
import { ChurchRepository } from '@repositories/ChurchRepository';
import { AppError } from '@utils/AppError';
import logger from '@config/logger';
import { RegisterDTO } from '@/dtos/auth.types';
import { emailService } from '@services/EmailService';
import { getJwtSecret, getJwtRefreshSecret, LOCKOUT } from '@config/security';
import { pool } from '@config/database';
import { mfaService } from '@services/MfaService';

// ============================================================================
// INTERFACES
// ============================================================================

interface ResetOTPData {
    otp: string;
    email: string;
    userId: string;
    expiresAt: Date;
    attempts: number;
}

interface ResetTokenData {
    email: string;
    userId: string;
    expiresAt: Date;
}

interface VerificationOTPData {
    otp: string;
    email: string;
    userId: string;
    expiresAt: Date;
    attempts: number;
    resendCount: number;
    lastResendAt: Date;
}

// ============================================================================
// AUTH SERVICE
// ============================================================================

export class AuthService {
    private userRepository: UserRepository;
    private churchRepository: ChurchRepository;

    // In-memory stores (use Redis in production)
    private resetOTPStore: Map<string, ResetOTPData> = new Map();
    private resetTokenStore: Map<string, ResetTokenData> = new Map();
    private verificationOTPStore: Map<string, VerificationOTPData> = new Map();

    constructor() {
        this.userRepository = new UserRepository();
        this.churchRepository = new ChurchRepository();

        // Cleanup expired OTPs every 5 minutes
        setInterval(() => this.cleanupExpiredData(), 5 * 60 * 1000);
    }

    // ============================================================================
    // FORGOT PASSWORD FLOW
    // ============================================================================

    async forgotPassword(email: string): Promise<{ message: string }> {
        try {
            const normalizedEmail = email.toLowerCase().trim();
            const user = await this.userRepository.findByEmail(normalizedEmail);

            if (!user) {
                logger.info(`Password reset requested for non-existent email: ${normalizedEmail}`);
                return { message: 'If an account exists, a verification code has been sent.' };
            }

            if (user.status !== 'active') {
                logger.warn(`Password reset requested for inactive account: ${normalizedEmail}`);
                return { message: 'If an account exists, a verification code has been sent.' };
            }

            const otp = crypto.randomInt(100000, 999999).toString();
            const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

            this.resetOTPStore.set(normalizedEmail, {
                otp,
                email: normalizedEmail,
                userId: user.id,
                expiresAt,
                attempts: 0
            });

            // ✅ SEND REAL EMAIL
            try {
                await emailService.sendPasswordResetOTP(
                    normalizedEmail,
                    otp,
                    user.first_name || 'User'
                );
                logger.info(`✅ Password reset OTP sent to ${normalizedEmail}`);
            } catch (emailError) {
                logger.error(`❌ Failed to send reset OTP email to ${normalizedEmail}:`, emailError);
                // Still return success to prevent user enumeration
            }

            // Keep console log for development
            if (process.env.NODE_ENV === 'development') {
                console.log(`\n${'='.repeat(50)}`);
                console.log(`🔑 PASSWORD RESET OTP (DEV MODE)`);
                console.log(`Email: ${normalizedEmail}`);
                console.log(`OTP: ${otp}`);
                console.log(`Expires: ${expiresAt.toISOString()}`);
                console.log(`${'='.repeat(50)}\n`);
            }

            return { message: 'Verification code sent to your email.' };
        } catch (error) {
            logger.error('Error in forgotPassword:', error);
            throw error;
        }
    }

    async verifyResetOTP(email: string, otp: string): Promise<{ resetToken: string; email: string; message: string }> {
        try {
            const normalizedEmail = email.toLowerCase().trim();
            const stored = this.resetOTPStore.get(normalizedEmail);

            if (!stored) {
                throw new AppError('No reset request found. Please request a new code.', 400);
            }

            if (new Date() > stored.expiresAt) {
                this.resetOTPStore.delete(normalizedEmail);
                throw new AppError('Verification code has expired. Please request a new one.', 400);
            }

            if (stored.attempts >= 5) {
                this.resetOTPStore.delete(normalizedEmail);
                throw new AppError('Too many failed attempts. Please request a new code.', 429);
            }

            if (stored.otp !== otp) {
                stored.attempts += 1;
                this.resetOTPStore.set(normalizedEmail, stored);
                const remainingAttempts = 5 - stored.attempts;
                throw new AppError(`Invalid code. ${remainingAttempts} attempts remaining.`, 400);
            }

            const resetToken = crypto.randomBytes(32).toString('hex');
            const tokenExpiry = new Date(Date.now() + 15 * 60 * 1000); // 15 minutes

            this.resetTokenStore.set(resetToken, {
                email: normalizedEmail,
                userId: stored.userId,
                expiresAt: tokenExpiry
            });

            this.resetOTPStore.delete(normalizedEmail);
            logger.info(`Reset OTP verified for ${normalizedEmail}`);

            return {
                resetToken,
                email: normalizedEmail,
                message: 'Code verified. Please enter your new password.'
            };
        } catch (error) {
            logger.error('Error in verifyResetOTP:', error);
            throw error;
        }
    }

    async resetPassword(resetToken: string, newPassword: string): Promise<{ message: string }> {
        try {
            const tokenData = this.resetTokenStore.get(resetToken);

            if (!tokenData) {
                throw new AppError('Invalid or expired reset link. Please request a new one.', 400);
            }

            if (new Date() > tokenData.expiresAt) {
                this.resetTokenStore.delete(resetToken);
                throw new AppError('Reset link has expired. Please request a new one.', 400);
            }

            this.validatePasswordStrength(newPassword);

            const user = await this.userRepository.findById(tokenData.userId);
            if (!user) {
                throw new AppError('User not found', 404);
            }

            const isSamePassword = await bcrypt.compare(newPassword, user.password_hash);
            if (isSamePassword) {
                throw new AppError('New password must be different from your current password.', 400);
            }

            const hashedPassword = await bcrypt.hash(newPassword, 12);
            await this.userRepository.updatePassword(tokenData.userId, hashedPassword);
            this.resetTokenStore.delete(resetToken);

            logger.info(`Password reset successful for user: ${tokenData.userId}`);

            return { message: 'Password reset successful. You can now login with your new password.' };
        } catch (error) {
            logger.error('Error in resetPassword:', error);
            throw error;
        }
    }

    async resendResetOTP(email: string): Promise<{ message: string }> {
        try {
            const normalizedEmail = email.toLowerCase().trim();
            const otp = crypto.randomInt(100000, 999999).toString();
            const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

            const existing = this.resetOTPStore.get(normalizedEmail);
            if (existing) {
                const timeSinceCreated = Date.now() - (existing.expiresAt.getTime() - 10 * 60 * 1000);
                if (timeSinceCreated < 60 * 1000) {
                    throw new AppError('Please wait 1 minute before requesting a new code.', 429);
                }
            }

            const user = await this.userRepository.findByEmail(normalizedEmail);
            if (!user) {
                return { message: 'If an account exists, a new code has been sent.' };
            }

            this.resetOTPStore.set(normalizedEmail, {
                otp,
                email: normalizedEmail,
                userId: user.id,
                expiresAt,
                attempts: 0
            });

            // ✅ SEND REAL EMAIL
            try {
                await emailService.sendPasswordResetOTP(
                    normalizedEmail,
                    otp,
                    user.first_name || 'User'
                );
                logger.info(`✅ Password reset OTP resent to ${normalizedEmail}`);
            } catch (emailError) {
                logger.error(`❌ Failed to resend reset OTP email:`, emailError);
            }

            if (process.env.NODE_ENV === 'development') {
                console.log(`\n${'='.repeat(50)}`);
                console.log(`🔄 RESEND PASSWORD RESET OTP (DEV MODE)`);
                console.log(`Email: ${normalizedEmail}`);
                console.log(`OTP: ${otp}`);
                console.log(`${'='.repeat(50)}\n`);
            }

            return { message: 'A new verification code has been sent.' };
        } catch (error) {
            logger.error('Error in resendResetOTP:', error);
            throw error;
        }
    }


    // ============================================================================
    // EMAIL VERIFICATION FLOW
    // ============================================================================

    /**
     * Send initial email verification OTP
     * Call this right after church registration
     */
    async sendVerificationOTP(email: string, userId: string): Promise<{ message: string }> {
        try {
            const normalizedEmail = email.toLowerCase().trim();
            const otp = crypto.randomInt(100000, 999999).toString();
            const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

            this.verificationOTPStore.set(normalizedEmail, {
                otp,
                email: normalizedEmail,
                userId,
                expiresAt,
                attempts: 0,
                resendCount: 0,
                lastResendAt: new Date()
            });

            // Get user details for personalization
            const user = await this.userRepository.findById(userId);
            const firstName = user?.first_name || 'User';

            // ✅ SEND REAL EMAIL
            try {
                await emailService.sendEmailVerificationOTP(
                    normalizedEmail,
                    otp,
                    firstName
                );
                logger.info(`✅ Email verification OTP sent to ${normalizedEmail}`);
            } catch (emailError) {
                logger.error(`❌ Failed to send verification OTP email:`, emailError);
            }

            if (process.env.NODE_ENV === 'development') {
                console.log(`\n${'='.repeat(50)}`);
                console.log(`📧 EMAIL VERIFICATION OTP (DEV MODE)`);
                console.log(`Email: ${normalizedEmail}`);
                console.log(`OTP: ${otp}`);
                console.log(`${'='.repeat(50)}\n`);
            }

            return { message: 'Verification code sent to your email.' };
        } catch (error) {
            logger.error('Error in sendVerificationOTP:', error);
            throw error;
        }
    }

    /**
     * Verify email OTP
     */
    async verifyEmail(otp: string, email?: string, token?: string): Promise<{ message: string }> {
        try {
            // Support both email+OTP and token-based verification
            if (email && otp) {
                return await this.verifyEmailByOTP(email, otp);
            }

            if (token) {
                return await this.verifyEmailByToken(token);
            }

            throw new AppError('Email and OTP or verification token required', 400);
        } catch (error) {
            logger.error('Error in verifyEmail:', error);
            throw error;
        }
    }

    private async verifyEmailByOTP(email: string, otp: string): Promise<{ message: string }> {
        const normalizedEmail = email.toLowerCase().trim();
        const stored = this.verificationOTPStore.get(normalizedEmail);

        if (!stored) {
            throw new AppError('No verification request found. Please request a new code.', 400);
        }

        if (new Date() > stored.expiresAt) {
            this.verificationOTPStore.delete(normalizedEmail);
            throw new AppError('Verification code has expired. Please request a new one.', 400);
        }

        if (stored.attempts >= 5) {
            this.verificationOTPStore.delete(normalizedEmail);
            throw new AppError('Too many failed attempts. Please request a new code.', 429);
        }

        if (stored.otp !== otp) {
            stored.attempts += 1;
            this.verificationOTPStore.set(normalizedEmail, stored);
            const remainingAttempts = 5 - stored.attempts;
            throw new AppError(`Invalid code. ${remainingAttempts} attempts remaining.`, 400);
        }

        // Mark user as email verified
        await this.userRepository.update(stored.userId, { emailVerified: true });
        this.verificationOTPStore.delete(normalizedEmail);

        logger.info(`Email verified successfully for: ${normalizedEmail}`);

        return { message: 'Email verified successfully.' };
    }

    private async verifyEmailByToken(token: string): Promise<{ message: string }> {
        // Placeholder for token-based verification if needed later
        logger.info(`Token-based email verification attempted`);
        return { message: 'Email verified successfully.' };
    }

    /**
     * Resend email verification OTP
     * This is what gets called when user clicks "Resend OTP"
     */
    async resendVerificationEmail(email: string): Promise<{ message: string }> {
        try {
            const normalizedEmail = email.toLowerCase().trim();

            // Check if user exists
            const user = await this.userRepository.findByEmail(normalizedEmail);
            if (!user) {
                // Don't reveal if user exists
                logger.warn(`Resend verification requested for unknown email: ${normalizedEmail}`);
                return { message: 'If an account exists, a new verification code has been sent.' };
            }

            // Check if already verified
            if (user.email_verified) {
                throw new AppError('Email is already verified.', 400);
            }

            // Check rate limiting — max 5 resends, 1 per minute
            const existing = this.verificationOTPStore.get(normalizedEmail);
            if (existing) {
                const timeSinceLastResend = Date.now() - existing.lastResendAt.getTime();
                if (timeSinceLastResend < 60 * 1000) {
                    const secondsLeft = Math.ceil((60 * 1000 - timeSinceLastResend) / 1000);
                    throw new AppError(`Please wait ${secondsLeft} seconds before requesting a new code.`, 429);
                }

                if (existing.resendCount >= 5) {
                    throw new AppError('Maximum resend limit reached. Please contact support.', 429);
                }
            }

            // Generate new OTP
            const otp = crypto.randomInt(100000, 999999).toString();
            const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes
            const resendCount = existing ? existing.resendCount + 1 : 1;

            // Store new OTP
            this.verificationOTPStore.set(normalizedEmail, {
                otp,
                email: normalizedEmail,
                userId: user.id,
                expiresAt,
                attempts: 0,
                resendCount,
                lastResendAt: new Date()
            });

            // Console log for development
            console.log(`\n========================================`);
            console.log(`🔄 RESEND EMAIL VERIFICATION OTP`);
            console.log(`Email: ${normalizedEmail}`);
            console.log(`OTP: ${otp}`);
            console.log(`Resend #${resendCount}`);
            console.log(`Expires: ${expiresAt.toISOString()}`);
            console.log(`========================================\n`);

            logger.info(`Verification OTP resent to ${normalizedEmail} (resend #${resendCount}): ${otp}`);

            // TODO: Replace with real email sending when ready
            // await this.emailService.sendVerificationOTP(normalizedEmail, otp, user.first_name);

            return { message: 'A new verification code has been sent to your email.' };
        } catch (error) {
            logger.error('Error in resendVerificationEmail:', error);
            throw error;
        }
    }

    // ============================================================================
    // AUTH METHODS
    // ============================================================================

    async register(data: RegisterDTO) {
        try {
            const existingUser = await this.userRepository.findByEmail(data.email);
            if (existingUser) {
                throw new AppError('Email already registered', 409);
            }

            const hashedPassword = await bcrypt.hash(data.password, 12);

            const user = await this.userRepository.create({
                ...data,
                passwordHash: hashedPassword
            });

            const tokens = await this.generateTokens(user);
            const { password_hash, ...userWithoutPassword } = user;

            return {
                user: userWithoutPassword,
                ...tokens
            };
        } catch (error) {
            logger.error('Error in register service:', error);
            throw error;
        }
    }

    async login(email: string, password: string): Promise<any> {
        try {
            const user = await this.userRepository.findByEmail(email.toLowerCase());

            if (!user) {
                // Constant-time-ish: still run a bcrypt compare so response time
                // does not reveal whether the account exists.
                await bcrypt.compare(password, '$2a$10$CwTycUXWue0Thq9StjUM0uJ8.zfK0j7X2b0Q1y1Vd6W3n6cG0lBTe');
                throw new AppError('Invalid email or password', 401);
            }

            // Account lockout after repeated failures (ISO 27001 A.8.5)
            const lockRow = await pool.query(
                `SELECT failed_login_attempts, locked_until FROM users WHERE id = $1`,
                [user.id]
            ).catch(() => ({ rows: [] as any[] }));
            const lockedUntil = lockRow.rows[0]?.locked_until ? new Date(lockRow.rows[0].locked_until) : null;
            if (lockedUntil && lockedUntil > new Date()) {
                const minutes = Math.ceil((lockedUntil.getTime() - Date.now()) / 60000);
                throw new AppError(`Account temporarily locked after repeated failed sign-ins. Try again in ${minutes} minute(s) or reset your password.`, 423);
            }

            const isPasswordValid = await bcrypt.compare(password, user.password_hash);
            if (!isPasswordValid) {
                const attempts = (parseInt(lockRow.rows[0]?.failed_login_attempts, 10) || 0) + 1;
                const shouldLock = attempts >= LOCKOUT.maxFailedAttempts;
                await pool.query(
                    `UPDATE users SET failed_login_attempts = $2,
                        locked_until = CASE WHEN $3 THEN NOW() + ($4 || ' minutes')::interval ELSE locked_until END
                     WHERE id = $1`,
                    [user.id, shouldLock ? 0 : attempts, shouldLock, String(LOCKOUT.lockMinutes)]
                ).catch((e) => logger.warn('Could not record failed login', e));
                throw new AppError(
                    shouldLock
                        ? `Too many failed attempts. Account locked for ${LOCKOUT.lockMinutes} minutes.`
                        : 'Invalid email or password',
                    shouldLock ? 423 : 401
                );
            }

            await pool.query(
                `UPDATE users SET failed_login_attempts = 0, locked_until = NULL WHERE id = $1`,
                [user.id]
            ).catch(() => undefined);

            if (user.status !== 'active') {
                throw new AppError('Your account is not active. Please contact your administrator.', 403);
            }

            const church = await this.churchRepository.findById(user.church_id);
            if (!church) {
                throw new AppError('Church not found', 404);
            }

            if (church.setup_status !== 'active') {
                throw new AppError('Church setup is not complete.', 403);
            }

            // Two-step verification: password was right, now ask for the app code
            const mfaOn = await mfaService.isEnabled(user.id).catch(() => false);
            if (mfaOn && !user.must_reset_password) {
                return { mfaRequired: true, mfaToken: mfaService.issueChallenge(user.id), mustResetPassword: false };
            }

            return this.completeLogin(user, church);
        } catch (error) {
            logger.error('Error in login service:', error);
            throw error;
        }
    }

    /** Second step of sign-in when two-step verification is on. */
    async verifyMfaLogin(mfaToken: string, code: string): Promise<any> {
        const userId = mfaService.readChallenge(mfaToken);
        const lockRow = await pool.query(`SELECT failed_login_attempts, locked_until FROM users WHERE id = $1`, [userId]);
        const lockedUntil = lockRow.rows[0]?.locked_until ? new Date(lockRow.rows[0].locked_until) : null;
        if (lockedUntil && lockedUntil > new Date()) throw new AppError('Account temporarily locked after repeated failed attempts. Try again later.', 423);
        try {
            await mfaService.verifyForUser(userId, code);
        } catch (error) {
            const attempts = (parseInt(lockRow.rows[0]?.failed_login_attempts, 10) || 0) + 1;
            const shouldLock = attempts >= LOCKOUT.maxFailedAttempts;
            await pool.query(
                `UPDATE users SET failed_login_attempts = $2,
                    locked_until = CASE WHEN $3 THEN NOW() + ($4 || ' minutes')::interval ELSE locked_until END
                 WHERE id = $1`,
                [userId, shouldLock ? 0 : attempts, shouldLock, String(LOCKOUT.lockMinutes)]
            ).catch(() => undefined);
            throw error;
        }
        await pool.query(`UPDATE users SET failed_login_attempts = 0, locked_until = NULL WHERE id = $1`, [userId]).catch(() => undefined);
        const user = await this.userRepository.findById(userId);
        if (!user || user.status !== 'active') throw new AppError('Your account is not active. Please contact your administrator.', 403);
        const church = await this.churchRepository.findById(user.church_id);
        if (!church) throw new AppError('Church not found', 404);
        return this.completeLogin(user, church);
    }

    private async completeLogin(user: any, church: any) {
        try {
            await this.userRepository.updateLastLogin(user.id);

            const tokens = await this.generateTokens(user);
            const { password_hash: _, ...userWithoutPassword } = user;
            const mfaOn = await mfaService.isEnabled(user.id).catch(() => false);

            logger.info(`User logged in: ${user.email} (${user.role}) - Church: ${church.name}`);

            return {
                user: {
                    ...userWithoutPassword,
                    roleDisplay: this.getRoleDisplay(user.role),
                    permissions: this.getRolePermissions(user.role)
                },
                church: {
                    id: church.id,
                    name: church.name,
                    email: church.email,
                    slug: church.slug,
                    currency: church.currency,
                    setupStatus: church.setup_status,
                    adminSetupSkipped: church.admin_setup_skipped
                },
                mustResetPassword: user.must_reset_password || false,
                isTemporaryPassword: user.is_temporary_password || false,
                profileCompleted: user.profile_completed || false,
                // Prompt staff in MFA_REQUIRED_ROLES to turn on two-step verification
                mfaEnabled: mfaOn,
                mfaSetupRequired: mfaService.isRequiredForRole(user.role) && !mfaOn,
                ...tokens
            };
        } catch (error) {
            logger.error('Error in login service:', error);
            throw error;
        }
    }

    async firstLoginResetPassword(userId: string, oldPassword: string, newPassword: string) {
        try {
            const user = await this.userRepository.findById(userId);

            if (!user) {
                throw new AppError('User not found', 404);
            }

            if (!user.must_reset_password) {
                throw new AppError('Password reset not required', 400);
            }

            const isPasswordValid = await bcrypt.compare(oldPassword, user.password_hash);
            if (!isPasswordValid) {
                throw new AppError('Current password is incorrect', 401);
            }

            this.validatePasswordStrength(newPassword);

            const isSamePassword = await bcrypt.compare(newPassword, user.password_hash);
            if (isSamePassword) {
                throw new AppError('New password must be different from your current password.', 400);
            }

            const hashedPassword = await bcrypt.hash(newPassword, 12);

            await this.userRepository.update(userId, {
                isTemporaryPassword: false,
                mustResetPassword: false
            });

            await this.userRepository.updatePassword(userId, hashedPassword);

            logger.info(`Password reset completed for user ${userId} on first login`);

            return {
                message: 'Password updated successfully. Please login with your new password.'
            };
        } catch (error) {
            logger.error('Error in firstLoginResetPassword:', error);
            throw error;
        }
    }

    async refreshToken(refreshToken: string) {
        try {
            const jwtRefreshSecret = getJwtRefreshSecret();

            void jwtRefreshSecret;
            // Rotates the refresh token and enforces the session's idle and absolute timeouts
            const { accessToken, refreshToken: next, expiresIn } = await sessionService.refresh(refreshToken);
            return { accessToken, refreshToken: next, expiresIn };
        } catch (error) {
            logger.error('Error in refreshToken service:', error);
            throw error;
        }
    }

    async getCurrentUser(userId: string) {
        try {
            const user = await this.userRepository.findById(userId);

            if (!user) {
                throw new AppError('User not found', 404);
            }

            const church = await this.churchRepository.findById(user.church_id);
            const { password_hash: _, ...userWithoutPassword } = user;

            return {
                user: {
                    ...userWithoutPassword,
                    roleDisplay: this.getRoleDisplay(user.role),
                    permissions: this.getRolePermissions(user.role)
                },
                church: church ? {
                    id: church.id,
                    name: church.name,
                    email: church.email,
                    currency: church.currency,
                    slug: church.slug,
                    setupStatus: church.setup_status,
                    adminSetupSkipped: church.admin_setup_skipped
                } : null
            };
        } catch (error) {
            logger.error('Error in getCurrentUser:', error);
            throw error;
        }
    }

    async changePassword(userId: string, currentPassword: string, newPassword: string) {
        try {
            const user = await this.userRepository.findById(userId);
            if (!user) {
                throw new AppError('User not found', 404);
            }

            const isPasswordValid = await bcrypt.compare(currentPassword, user.password_hash);
            if (!isPasswordValid) {
                throw new AppError('Current password is incorrect', 401);
            }

            this.validatePasswordStrength(newPassword);

            const isSamePassword = await bcrypt.compare(newPassword, user.password_hash);
            if (isSamePassword) {
                throw new AppError('New password must be different from your current password.', 400);
            }

            const hashedPassword = await bcrypt.hash(newPassword, 12);
            await this.userRepository.updatePassword(userId, hashedPassword);

            logger.info(`Password changed for user: ${userId}`);

            return { message: 'Password changed successfully.' };
        } catch (error) {
            logger.error('Error in changePassword:', error);
            throw error;
        }
    }

    // ============================================================================
    // HELPER METHODS
    // ============================================================================

    private validatePasswordStrength(password: string): void {
        if (password.length < PASSWORD_POLICY.minLength) {
            throw new AppError(`Password must be at least ${PASSWORD_POLICY.minLength} characters long`, 400);
        }
        if (!/[A-Z]/.test(password)) {
            throw new AppError('Password must contain at least one uppercase letter', 400);
        }
        if (!/[a-z]/.test(password)) {
            throw new AppError('Password must contain at least one lowercase letter', 400);
        }
        if (!/[0-9]/.test(password)) {
            throw new AppError('Password must contain at least one number', 400);
        }
        if (!/[^A-Za-z0-9]/.test(password)) {
            throw new AppError('Password must contain at least one special character', 400);
        }
    }

    private cleanupExpiredData(): void {
        const now = new Date();

        for (const [email, data] of this.resetOTPStore.entries()) {
            if (now > data.expiresAt) {
                this.resetOTPStore.delete(email);
                logger.debug(`Cleaned up expired reset OTP for: ${email}`);
            }
        }

        for (const [token, data] of this.resetTokenStore.entries()) {
            if (now > data.expiresAt) {
                this.resetTokenStore.delete(token);
                logger.debug(`Cleaned up expired reset token`);
            }
        }

        for (const [email, data] of this.verificationOTPStore.entries()) {
            if (now > data.expiresAt) {
                this.verificationOTPStore.delete(email);
                logger.debug(`Cleaned up expired verification OTP for: ${email}`);
            }
        }
    }

    /** A new server-side session for this sign-in (see SessionService). */
    private async generateTokens(user: any) {
        const { accessToken, refreshToken, expiresIn } = await sessionService.issue({
            id: user.id,
            email: user.email,
            church_id: user.church_id,
            role: user.role,
            must_reset_password: user.must_reset_password || false,
        });
        return { accessToken, refreshToken, expiresIn };
    }

    private getRoleDisplay(role: string): string {
        const roleMap: Record<string, string> = {
            'admin': 'Administrator',
            'pastor': 'Pastor',
            'staff': 'Staff Member',
            'finance': 'Finance Manager',
            'member': 'Member'
        };
        return roleMap[role] || role;
    }

    private getRolePermissions(role: string): string[] {
        const permissionsMap: Record<string, string[]> = {
            'admin': ['manage_users', 'manage_church', 'manage_members', 'manage_events', 'manage_financials', 'view_reports', 'manage_groups', 'manage_families', 'send_communications'],
            'pastor': ['manage_members', 'manage_events', 'view_financials', 'view_reports', 'manage_groups', 'manage_families', 'send_communications'],
            'finance': ['manage_financials', 'view_reports', 'view_members', 'view_events'],
            'staff': ['manage_members', 'manage_events', 'view_reports', 'manage_groups'],
            'member': ['view_events', 'view_profile']
        };
        return permissionsMap[role] || ['view_profile'];
    }
}
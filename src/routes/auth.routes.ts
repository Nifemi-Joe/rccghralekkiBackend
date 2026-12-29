import { Router } from 'express';
import { AuthController } from '@controllers/AuthController';
import { validateRequest } from '@middleware/validateRequest';
import { strictRateLimiter } from '@middleware/rateLimiter';
import { authenticate } from '@middleware/authenticate';
import { mfaService } from '@services/MfaService';
import { AuthService } from '@services/AuthService';
import { successResponse } from '@utils/responseHandler';
import { AppError } from '@utils/AppError';
import bcrypt from 'bcryptjs';
import { pool } from '@config/database';
import { sessionService } from '@services/SessionService';
import { clearRefreshCookie } from '@middleware/refreshCookie';
import {
    loginSchema,
    registerSchema,
    forgotPasswordSchema,
    resetPasswordSchema,
    verifyEmailSchema,
    firstLoginResetPasswordSchema,
    verifyResetOTPSchema,
} from '@validators/auth.validator';

const router = Router();
const wrap = (fn: (req: any, res: any) => Promise<void>) => (req: any, res: any, next: any) => fn(req, res).catch(next);

const authController = new AuthController();

/**
 * @route   POST /api/auth/register
 * @desc    Register a new user
 * @access  Public
 */
router.post(
    '/register',
    strictRateLimiter,
    validateRequest(registerSchema),
    authController.register
);

/**
 * @route   POST /api/auth/login
 * @desc    Login user and return tokens
 * @access  Public
 */
router.post(
    '/login',
    strictRateLimiter,
    validateRequest(loginSchema),
    authController.login
);

/**
 * @route   POST /api/auth/first-login-reset
 * @desc    Reset password on first login with temporary password
 * @access  Public
 */
router.post(
    '/first-login-reset-password',
    strictRateLimiter,
    validateRequest(firstLoginResetPasswordSchema),
    authController.firstLoginResetPassword
);

/**
 * @route   POST /api/auth/refresh
 * @desc    Refresh access token using refresh token
 * @access  Public
 */
router.post(
    '/refresh',
    authController.refreshToken
);

/**
 * @route   POST /api/auth/logout
 * @desc    Logout user (client should delete tokens)
 * @access  Public
 */
router.post(
    '/logout',
    authController.logout
);

/** Sign out of every device (keeps nothing). */
router.post('/logout-all', authenticate, wrap(async (req, res) => {
    const count = await sessionService.revokeAll(req.user!.id, 'signed_out_everywhere');
    clearRefreshCookie(res);
    successResponse(res, { sessionsEnded: count }, 'Signed out on every device');
}));

/** The caller's live sessions (signed-in devices). */
router.get('/sessions', authenticate, wrap(async (req, res) => {
    successResponse(res, await sessionService.list(req.user!.id, (req.user as any).sid));
}));

/** End one of the caller's own sessions. */
router.delete('/sessions/:id', authenticate, wrap(async (req, res) => {
    const id = String(req.params.id);
    const { rows } = await pool.query(`SELECT 1 FROM user_sessions WHERE id = $1 AND user_id = $2`, [id, req.user!.id]);
    if (!rows[0]) throw new AppError('Session not found', 404);
    await sessionService.revokeSession(id, 'ended_by_user');
    successResponse(res, null, 'That device has been signed out');
}));

// ============================================
// PASSWORD RESET FLOW
// ============================================

/**
 * @route   POST /api/auth/forgot-password
 * @desc    Send OTP to user's email for password reset
 * @access  Public
 */
router.post(
    '/forgot-password',
    strictRateLimiter,
    validateRequest(forgotPasswordSchema),
    authController.forgotPassword
);

/**
 * @route   POST /api/auth/verify-reset-otp
 * @desc    Verify OTP and get reset token
 * @access  Public
 */
router.post(
    '/verify-reset-otp',
    strictRateLimiter,
    validateRequest(verifyResetOTPSchema),
    authController.verifyResetOTP
);

/**
 * @route   POST /api/auth/resend-reset-otp
 * @desc    Resend OTP for password reset
 * @access  Public
 */
router.post(
    '/resend-reset-otp',
    strictRateLimiter,
    validateRequest(forgotPasswordSchema),
    authController.resendResetOTP
);

/**
 * @route   POST /api/auth/reset-password
 * @desc    Reset password using reset token
 * @access  Public
 */
router.post(
    '/reset-password',
    strictRateLimiter,
    validateRequest(resetPasswordSchema),
    authController.resetPassword
);

// ============================================
// EMAIL VERIFICATION FLOW
// ============================================

/**
 * @route   POST /api/auth/verify-email
 * @desc    Verify user's email with token
 * @access  Public
 */
router.post(
    '/verify-email',
    validateRequest(verifyEmailSchema),
    authController.verifyEmail
);

/**
 * @route   POST /api/auth/resend-verification
 * @desc    Resend email verification link
 * @access  Public
 */
router.post(
    '/resend-verification',
    strictRateLimiter,
    authController.resendVerification
);

// ============================================
// AUTHENTICATED ROUTES
// ============================================

/**
 * @route   GET /api/auth/me
 * @desc    Get current authenticated user
 * @access  Private
 */
router.get(
    '/me',
    authenticate,
    authController.getCurrentUser
);

// ============================================
// TWO-STEP VERIFICATION (TOTP) — ISO 27001 A.8.5
// ============================================
const authServiceForMfa = new AuthService();

/** Second sign-in step: { mfaToken, code } → normal login response */
router.post('/mfa/verify', strictRateLimiter, wrap(async (req, res) => {
    const { mfaToken, code } = req.body || {};
    if (!mfaToken || !code) throw new AppError('Verification code is required', 400);
    const result = await authServiceForMfa.verifyMfaLogin(String(mfaToken), String(code));
    successResponse(res, result, 'Login successful');
}));

router.get('/mfa/status', authenticate, wrap(async (req, res) => {
    successResponse(res, await mfaService.status(req.user.id));
}));

router.post('/mfa/setup', authenticate, strictRateLimiter, wrap(async (req, res) => {
    successResponse(res, await mfaService.beginSetup(req.user.id), 'Scan the QR code with your authenticator app');
}));

router.post('/mfa/enable', authenticate, strictRateLimiter, wrap(async (req, res) => {
    const result = await mfaService.enable(req.user.id, String(req.body?.code || ''));
    successResponse(res, result, 'Two-step verification is on. Save your recovery codes somewhere safe.');
}));

const confirmPassword = async (userId: string, password: string) => {
    const { rows } = await pool.query(`SELECT password_hash FROM users WHERE id = $1`, [userId]);
    if (!rows[0] || !password || !(await bcrypt.compare(password, rows[0].password_hash))) throw new AppError('Password is incorrect', 400);
};

router.post('/mfa/disable', authenticate, strictRateLimiter, wrap(async (req, res) => {
    await confirmPassword(req.user.id, String(req.body?.password || ''));
    await mfaService.disable(req.user.id, String(req.body?.code || ''));
    successResponse(res, { enabled: false }, 'Two-step verification is off');
}));

router.post('/mfa/recovery-codes', authenticate, strictRateLimiter, wrap(async (req, res) => {
    await confirmPassword(req.user.id, String(req.body?.password || ''));
    successResponse(res, await mfaService.regenerateRecoveryCodes(req.user.id, String(req.body?.code || '')), 'New recovery codes created; the old ones no longer work');
}));

export default router;
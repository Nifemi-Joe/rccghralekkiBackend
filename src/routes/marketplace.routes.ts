// src/routes/marketplace.routes.ts
// Members' marketplace. Mounted at /marketplace. Every route needs a login.
// Buying and selling are open to every member; /admin/* needs the marketplace permission.
import { Router } from 'express';
import { authenticate } from '@middleware/authenticate';
import { catchAsync } from '@utils/catchAsync';
import { successResponse } from '@utils/responseHandler';
import { AppError } from '@utils/AppError';
import { marketplace } from '@services/MarketplaceService';
import { actor, can, qs, requireCan, uuidParam } from '@utils/routeHelpers';

const router = Router();
router.use(authenticate);

// ---- Browse ---------------------------------------------------------------
router.get('/home', catchAsync(async (req, res) => {
    const a = actor(req);
    const settings = await marketplace.settings(a.churchId);
    const isAdmin = await can(a, 'marketplace', 'view');
    if (!settings.enabled) return successResponse(res, { settings: marketplace.publicSettings(settings), featured: [], latest: [], isAdmin });
    const [featured, latest, popular, mine] = await Promise.all([
        marketplace.listProducts(a.churchId, { featured: true, pageSize: 8 }, a.id),
        marketplace.listProducts(a.churchId, { sort: 'newest', pageSize: 12 }, a.id),
        marketplace.listProducts(a.churchId, { sort: 'popular', pageSize: 8 }, a.id),
        marketplace.myVendor(a),
    ]);
    successResponse(res, { settings: marketplace.publicSettings(settings), featured: featured.products, latest: latest.products, popular: popular.products, myVendor: mine.vendor, isAdmin });
}));

router.get('/products', catchAsync(async (req, res) => {
    const a = actor(req);
    successResponse(res, await marketplace.listProducts(a.churchId, {
        q: qs(req, 'q'), category: qs(req, 'category', 60), sort: qs(req, 'sort', 20),
        vendorId: qs(req, 'vendorId', 40), page: Number(req.query.page) || 1, pageSize: Number(req.query.pageSize) || 24,
        minPrice: req.query.minPrice !== undefined ? Number(req.query.minPrice) : undefined,
        maxPrice: req.query.maxPrice !== undefined ? Number(req.query.maxPrice) : undefined,
    }, a.id));
}));

router.get('/products/:idOrSlug', catchAsync(async (req, res) => {
    const a = actor(req);
    const isAdmin = await can(a, 'marketplace', 'view');
    successResponse(res, await marketplace.getProduct(a.churchId, String(req.params.idOrSlug).slice(0, 120), a.id, isAdmin ? 'admin' : 'member'));
}));

router.post('/products/:id/favorite', catchAsync(async (req, res) => {
    successResponse(res, await marketplace.toggleFavorite(actor(req), uuidParam(req.params.id)));
}));

router.post('/products/:id/share', catchAsync(async (req, res) => {
    successResponse(res, await marketplace.recordShare(actor(req).churchId, uuidParam(req.params.id)));
}));

router.get('/favorites', catchAsync(async (req, res) => {
    successResponse(res, await marketplace.favorites(actor(req)));
}));

router.get('/stores/:slug', catchAsync(async (req, res) => {
    successResponse(res, await marketplace.publicVendor(actor(req).churchId, String(req.params.slug).slice(0, 80), 'member'));
}));

// ---- Buy ------------------------------------------------------------------
router.post('/cart/quote', catchAsync(async (req, res) => {
    const q = await marketplace.quote(actor(req).churchId, req.body || {});
    const { lines, ...rest } = q;
    successResponse(res, { ...rest, lines: lines.map((l: any) => ({ productId: l.product.id, title: l.product.title, quantity: l.qty, unitPrice: l.unit, lineTotal: l.line, stock: l.product.stock })) });
}));

router.post('/checkout', catchAsync(async (req, res) => {
    const a = actor(req);
    successResponse(res, await marketplace.checkout(a.churchId, { userId: a.id }, req.body || {}, 'app'), 'Order placed', 201);
}));

router.get('/payments/verify/:reference', catchAsync(async (req, res) => {
    const ref = String(req.params.reference);
    if (ref.startsWith('MKT-')) return successResponse(res, await marketplace.confirmOrderPayment(ref));
    if (ref.startsWith('VND-')) return successResponse(res, await marketplace.confirmVendorPayment(ref));
    throw new AppError('Unknown payment reference', 400);
}));

router.get('/orders/mine', catchAsync(async (req, res) => {
    successResponse(res, await marketplace.myOrders(actor(req)));
}));

router.get('/orders/:id', catchAsync(async (req, res) => {
    successResponse(res, await marketplace.orderFor(actor(req), uuidParam(req.params.id)));
}));

router.post('/orders/:id/cancel', catchAsync(async (req, res) => {
    successResponse(res, await marketplace.buyerCancel(actor(req), uuidParam(req.params.id)), 'Order cancelled');
}));

router.post('/orders/:id/received', catchAsync(async (req, res) => {
    successResponse(res, await marketplace.buyerConfirmReceived(actor(req), uuidParam(req.params.id)), 'Thanks — order completed');
}));

router.post('/orders/:id/review', catchAsync(async (req, res) => {
    successResponse(res, await marketplace.review(actor(req), uuidParam(req.params.id), req.body || {}), 'Thanks for your review');
}));

// ---- Messages -------------------------------------------------------------
router.get('/conversations', catchAsync(async (req, res) => {
    successResponse(res, await marketplace.conversations(actor(req)));
}));

router.get('/conversations/unread', catchAsync(async (req, res) => {
    successResponse(res, await marketplace.unreadCount(actor(req)));
}));

router.post('/conversations', catchAsync(async (req, res) => {
    const b = req.body || {};
    successResponse(res, await marketplace.startConversation(actor(req), {
        vendorId: uuidParam(b.vendorId, 'store'), productId: b.productId ? uuidParam(b.productId) : undefined,
        orderId: b.orderId ? uuidParam(b.orderId) : undefined, body: String(b.body || ''),
    }), 'Message sent', 201);
}));

router.get('/conversations/:id', catchAsync(async (req, res) => {
    successResponse(res, await marketplace.messages(actor(req), uuidParam(req.params.id)));
}));

router.post('/conversations/:id/messages', catchAsync(async (req, res) => {
    successResponse(res, await marketplace.send(actor(req), uuidParam(req.params.id), String(req.body?.body || '')), 'Sent', 201);
}));

// ---- Sell -----------------------------------------------------------------
router.get('/vendor/me', catchAsync(async (req, res) => {
    successResponse(res, await marketplace.myVendor(actor(req)));
}));

router.post('/vendor', catchAsync(async (req, res) => {
    successResponse(res, await marketplace.apply(actor(req), req.body || {}), 'Store created', 201);
}));

router.put('/vendor', catchAsync(async (req, res) => {
    successResponse(res, await marketplace.updateVendor(actor(req), req.body || {}), 'Store saved');
}));

router.post('/vendor/close', catchAsync(async (req, res) => {
    successResponse(res, await marketplace.closeStore(actor(req)), 'Store closed');
}));

router.get('/vendor/banks', catchAsync(async (_req, res) => {
    successResponse(res, await marketplace.banks());
}));

router.post('/vendor/payout', catchAsync(async (req, res) => {
    successResponse(res, await marketplace.setPayout(actor(req), req.body || {}), 'Bank account saved — you can now take online payments');
}));

router.post('/vendor/subscribe', catchAsync(async (req, res) => {
    successResponse(res, await marketplace.subscribe(actor(req), String(req.body?.plan || 'monthly'), typeof req.body?.returnUrl === 'string' ? req.body.returnUrl : undefined));
}));

router.get('/vendor/stats', catchAsync(async (req, res) => {
    successResponse(res, await marketplace.vendorStats(actor(req)));
}));

router.get('/vendor/products', catchAsync(async (req, res) => {
    successResponse(res, await marketplace.vendorProducts(actor(req)));
}));

router.post('/vendor/products', catchAsync(async (req, res) => {
    successResponse(res, await marketplace.createProduct(actor(req), req.body || {}), 'Product added', 201);
}));

router.put('/vendor/products/:id', catchAsync(async (req, res) => {
    successResponse(res, await marketplace.updateProduct(actor(req), uuidParam(req.params.id), req.body || {}), 'Product saved');
}));

router.delete('/vendor/products/:id', catchAsync(async (req, res) => {
    successResponse(res, await marketplace.deleteProduct(actor(req), uuidParam(req.params.id)), 'Product deleted');
}));

router.get('/vendor/orders', catchAsync(async (req, res) => {
    successResponse(res, await marketplace.vendorOrders(actor(req), qs(req, 'status', 30)));
}));

router.patch('/vendor/orders/:id/status', catchAsync(async (req, res) => {
    successResponse(res, await marketplace.vendorUpdateOrder(actor(req), uuidParam(req.params.id), String(req.body?.status || ''), req.body?.note), 'Order updated');
}));

router.post('/vendor/orders/:id/message', catchAsync(async (req, res) => {
    successResponse(res, await marketplace.messageBuyer(actor(req), uuidParam(req.params.id), String(req.body?.body || '')), 'Message sent');
}));

router.post('/vendor/reviews/:id/reply', catchAsync(async (req, res) => {
    successResponse(res, await marketplace.replyToReview(actor(req), uuidParam(req.params.id), String(req.body?.reply || '')), 'Reply saved');
}));

// ---- Church admin ---------------------------------------------------------
router.get('/admin/settings', catchAsync(async (req, res) => {
    const a = actor(req);
    await requireCan(a, 'marketplace', 'view');
    successResponse(res, await marketplace.settings(a.churchId));
}));

router.put('/admin/settings', catchAsync(async (req, res) => {
    const a = actor(req);
    await requireCan(a, 'marketplace', 'edit');
    successResponse(res, await marketplace.saveSettings(a, req.body || {}), 'Marketplace settings saved');
}));

router.get('/admin/stats', catchAsync(async (req, res) => {
    const a = actor(req);
    await requireCan(a, 'marketplace', 'view');
    successResponse(res, await marketplace.adminStats(a.churchId));
}));

router.get('/admin/vendors', catchAsync(async (req, res) => {
    const a = actor(req);
    await requireCan(a, 'marketplace', 'view');
    successResponse(res, await marketplace.adminVendors(a.churchId, qs(req, 'status', 20)));
}));

router.post('/admin/vendors/:id/:action', catchAsync(async (req, res) => {
    const a = actor(req);
    const action = String(req.params.action);
    if (!['approve', 'reject', 'suspend', 'reactivate', 'extend', 'message'].includes(action)) throw new AppError('Unknown action', 400);
    await requireCan(a, 'marketplace', action === 'approve' || action === 'reject' ? 'approve' : 'edit');
    if (action === 'message') return successResponse(res, await marketplace.adminMessageVendor(a, uuidParam(req.params.id), String(req.body?.body || '')), 'Message sent');
    successResponse(res, await marketplace.adminVendorAction(a, uuidParam(req.params.id), action as any, req.body || {}), 'Store updated');
}));

router.get('/admin/products', catchAsync(async (req, res) => {
    const a = actor(req);
    await requireCan(a, 'marketplace', 'view');
    successResponse(res, await marketplace.adminProducts(a.churchId, qs(req, 'status', 20)));
}));

router.post('/admin/products/:id/:action', catchAsync(async (req, res) => {
    const a = actor(req);
    const action = String(req.params.action);
    if (!['approve', 'reject', 'feature', 'unfeature', 'remove'].includes(action)) throw new AppError('Unknown action', 400);
    await requireCan(a, 'marketplace', action === 'approve' || action === 'reject' ? 'approve' : 'edit');
    successResponse(res, await marketplace.adminProductAction(a, uuidParam(req.params.id), action as any, req.body?.reason), 'Product updated');
}));

router.get('/admin/orders', catchAsync(async (req, res) => {
    const a = actor(req);
    await requireCan(a, 'marketplace', 'view');
    successResponse(res, await marketplace.adminOrders(a.churchId, qs(req, 'status', 30)));
}));

export default router;

import express from 'express';
import rateLimit from 'express-rate-limit';

// Chat hỗ trợ 2 chiều user ↔ admin.
// - Mọi route đều qua requireAuth (JWT ví đã đăng nhập).
// - User chỉ đọc/ghi hội thoại của chính mình (wallet = req.user.address).
// - Nhân sự hỗ trợ (QUẢN LÝ rank 2 / ADMIN rank 3) đọc được hội thoại của mọi
//   ví qua ?wallet= và reply bằng POST { text, toWallet }.
// messageModel: mongoose model SupportMessage; getRoleRank: async (addr) => 0..3
const ADDR_RE = /^0x[a-f0-9]{40}$/;
const MAX_LEN = 2000;

export function createChat({ messageModel, requireAuth, getRoleRank, onUserMessage }) {
    const router = express.Router();
    router.use(requireAuth);

    const isAdmin = async (req) => {
        const r = req.user.roleRank;
        if (r >= 2) return true;
        try { return (await getRoleRank(req.user.address)) >= 2; }
        catch { return false; }
    };

    const pub = (m) => ({ id: String(m._id), from: m.from, text: m.text, at: m.createdAt, read: m.readAt != null });

    // Chống spam THEO VÍ (keyGenerator chạy sau requireAuth → req.user có sẵn).
    // IP limiter ở server.js dễ bypass bằng VPN/nhiều IP; ví thì không.
    // GET polling 5s KHÔNG bị ảnh hưởng — chỉ giới hạn route ghi.
    const sendLimiter = rateLimit({
        windowMs: 60 * 1000, max: 10,
        keyGenerator: (req) => `chat:${req.user.address}`,
        standardHeaders: true, legacyHeaders: false
    });

    // GET /messages?wallet=&after= — user: của chính mình; admin: của ví chỉ định
    router.get('/messages', async (req, res) => {
        try {
            const admin = await isAdmin(req);
            const param = String(req.query.wallet || '').toLowerCase();
            let wallet;
            if (admin && param) {
                // Chỉ admin được xem hội thoại của ví khác
                if (!ADDR_RE.test(param)) {
                    return res.status(400).json({ success: false, message: 'Tham số wallet không hợp lệ' });
                }
                wallet = param;
            } else {
                wallet = req.user.address; // user (hoặc admin không chỉ định) → của chính mình
            }
            const after = Number(req.query.after) || 0;
            const q = { wallet };
            if (after) q.createdAt = { $gt: after };
            const msgs = await messageModel.find(q).sort({ createdAt: 1 }).limit(500).lean();
            // Đánh dấu đã đọc chiều ngược lại: user đọc tin admin, admin đọc tin user
            await messageModel.updateMany(
                { wallet, from: admin ? 'user' : 'admin', readAt: null },
                { $set: { readAt: Date.now() } }
            );
            res.json({ success: true, messages: msgs.map(pub) });
        } catch (e) {
            res.status(500).json({ success: false, message: 'Lỗi tải tin nhắn' });
        }
    });

    // GET /conversations — chỉ admin: mỗi ví 1 dòng, kèm tin cuối + số tin user chưa đọc
    router.get('/conversations', async (req, res) => {
        try {
            if (!(await isAdmin(req))) {
                return res.status(403).json({ success: false, message: 'Chỉ quản trị viên / quản lý mới xem danh sách hội thoại' });
            }
            const convos = await messageModel.aggregate([
                { $sort: { createdAt: -1 } },
                { $group: {
                    _id: '$wallet',
                    lastText: { $first: '$text' },
                    lastFrom: { $first: '$from' },
                    lastAt: { $first: '$createdAt' },
                    unread: { $sum: { $cond: [{ $and: [{ $eq: ['$from', 'user'] }, { $eq: ['$readAt', null] }] }, 1, 0] } }
                }},
                { $sort: { lastAt: -1 } },
                { $limit: 200 }
            ]);
            res.json({
                success: true,
                conversations: convos.map(c => ({
                    wallet: c._id, lastText: c.lastText, lastFrom: c.lastFrom,
                    lastAt: c.lastAt, unread: c.unread
                }))
            });
        } catch (e) {
            res.status(500).json({ success: false, message: 'Lỗi tải danh sách hội thoại' });
        }
    });

    // POST /messages { text, toWallet? }
    // User: { text } → from='user', wallet=chính mình.
    // Admin: { text, toWallet } → from='admin', wallet=ví user được reply.
    router.post('/messages', sendLimiter, async (req, res) => {
        try {
            const text = String(req.body?.text || '').trim().slice(0, MAX_LEN);
            if (!text) return res.status(400).json({ success: false, message: 'Tin nhắn trống' });
            const admin = await isAdmin(req);
            const to = String(req.body?.toWallet || '').toLowerCase();
            let wallet, from;
            if (to) {
                // Admin reply vào hội thoại của user chỉ định
                if (!admin || !ADDR_RE.test(to)) {
                    return res.status(400).json({ success: false, message: 'toWallet không hợp lệ' });
                }
                wallet = to;
                from = 'admin';
            } else {
                // Không chỉ định → gửi với tư cách user vào hội thoại của chính mình
                wallet = req.user.address;
                from = 'user';
            }
            const doc = await messageModel.create({ wallet, from, text });
            // User gửi tin: nếu đây là tin user CHƯA ĐỌC đầu tiên của hội thoại
            // → báo admin/quản lý (1 lần mỗi đợt câu hỏi, không spam mỗi tin nhắn)
            if (from === 'user' && onUserMessage) {
                try {
                    const unread = await messageModel.countDocuments({ wallet, from: 'user', readAt: null });
                    if (unread === 1) onUserMessage(wallet, text).catch(() => {});
                } catch { /* hook lỗi không chặn gửi tin */ }
            }
            res.json({ success: true, message: pub(doc) });
        } catch (e) {
            res.status(500).json({ success: false, message: 'Lỗi gửi tin nhắn' });
        }
    });

    return router;
}

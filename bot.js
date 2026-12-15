import express from 'express';
import rateLimit from 'express-rate-limit';
import { matchFaq } from './assets/js/chatFaq.js';

// =====================================================================
// BOT HỖ TRỢ THÔNG MINH — POST /api/chat/bot
// Pipeline: FAQ từ khóa → tra cứu metadata tài liệu trong MongoDB
// (phân quyền: user chỉ thấy file mình up + file public) → Gemini AI
// tổng hợp câu trả lời. Không đọc được nội dung file (AES-256).
// POST /api/chat/escalate — user gọi admin: lưu tin + báo ADMIN/QUẢN LÝ.
// notifyAdmins() cũng được chat.js gọi khi user gửi tin đầu tiên chưa đọc.
// =====================================================================

const MAX_LEN = 2000;
const AI_TIMEOUT_MS = 15000;
const MAX_KW = 5;
const STOP = new Set(('tai lieu file cua toi minh cho xem tim tra cai nhung cac la gi nao duoc va co khong xin chao ve he thong trong o tren voi nay theo nhu the nao bao nhieu khi nao').split(' '));

const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const short = (a) => `${String(a).slice(0, 6)}…${String(a).slice(-4)}`;

function keywordsOf(text) {
    return [...new Set(
        String(text).toLowerCase()
            .normalize('NFD').replace(/[̀-ͯ]/g, '')
            .replace(/đ/g, 'd')
            .split(/[^a-z0-9]+/)
            .filter(w => w.length >= 3 && !STOP.has(w))
    )].slice(0, MAX_KW);
}

const fileStatus = (f) => {
    if (f.isRevoked) return 'ĐÃ THU HỒI';
    if (f.expiresAt && f.expiresAt > 0 && f.expiresAt * 1000 < Date.now()) return 'HẾT HẠN';
    return 'HIỆU LỰC';
};

export function createChatBot({ batchModel, walletModel, notificationModel, requireAuth, getRoleRank, ai }) {
    const router = express.Router();
    router.use(requireAuth);

    const isAdmin = async (req) => {
        const r = req.user.roleRank;
        if (r >= 2) return true;
        try { return (await getRoleRank(req.user.address)) >= 2; }
        catch { return false; }
    };

    // Báo toàn bộ ADMIN + QUẢN LÝ đang ACTIVE về 1 sự kiện chat
    async function notifyAdmins(walletAddress, preview) {
        if (!walletModel || !notificationModel) return;
        try {
            const staff = await walletModel.find({
                role: { $in: ['ADMIN', 'QUẢN LÝ'] }, status: 'ACTIVE'
            }).select('address').lean();
            const text = String(preview || '').slice(0, 140);
            await Promise.all(staff.map(s => notificationModel.create({
                address: s.address, type: 'chat_escalation',
                title: 'Tin nhắn hỗ trợ mới',
                message: `${short(walletAddress)}: ${text}`,
                meta: { wallet: walletAddress }
            })));
        } catch (e) {
            console.warn('[chat-bot] notifyAdmins lỗi:', e.message);
        }
    }

    // Tra cứu tài liệu theo từ khóa trong câu hỏi — trả metadata tối đa 8 file
    async function searchDocs(req, text, admin) {
        if (!batchModel) return [];
        const kws = keywordsOf(text);
        if (!kws.length) return [];
        const addr = req.user.address;
        // Ứng viên: fileName khớp BẤT KỲ từ khóa nào (regex escape an toàn)
        const batches = await batchModel.find({
            'files.fileName': { $regex: kws.map(escRe).join('|'), $options: 'i' }
        }).select('batchId uploader timestamp files').limit(40).lean();
        const out = [];
        for (const b of batches) {
            for (const f of (b.files || [])) {
                const name = String(f.fileName || '');
                const n = name.toLowerCase();
                // file phải khớp ít nhất 1 từ khóa (dạng không dấu cũng tính qua includes thường)
                const hit = kws.some(k => n.includes(k) || name.toLowerCase().includes(k));
                if (!hit) continue;
                // Phân quyền: admin thấy hết; user thường chỉ thấy file mình up hoặc public
                if (!admin && f.uploader !== addr && f.visibility !== 'public') continue;
                out.push({
                    fileName: name || '(không tên)',
                    docId: String(f.docId || '').slice(0, 18),
                    uploader: short(f.uploader || b.uploader || '?'),
                    at: b.timestamp,
                    status: fileStatus(f),
                    visibility: f.visibility || 'private'
                });
                if (out.length >= 8) return out;
            }
        }
        return out;
    }

    const fmtDoc = (d) => `- "${d.fileName}" (docId ${d.docId}…, up bởi ${d.uploader}, ${new Date(d.at).toLocaleDateString('vi-VN')}, trạng thái ${d.status}${d.visibility === 'public' ? ', công khai' : ''})`;

    const fallbackFromDocs = (docs) =>
        `Mình tìm thấy ${docs.length} tài liệu liên quan:\n${docs.map(fmtDoc).join('\n')}\nBạn cần thêm thông tin gì về các tài liệu này không?`;

    async function askGemini(text, docs, history, admin) {
        if (!ai) return null;
        const docsBlock = docs.length
            ? docs.map(fmtDoc).join('\n')
            : '(không tìm thấy tài liệu nào khớp câu hỏi)';
        const histBlock = (history || []).slice(-6)
            .map(h => `${h.from === 'user' ? 'Người dùng' : 'Bot'}: ${String(h.text).slice(0, 200)}`)
            .join('\n');
        const prompt = [
            'Bạn là Trợ lý ảo của hệ thống Blockchain Data Integrity — nền tảng đóng dấu & xác thực tài liệu bằng blockchain Ethereum Sepolia, lưu trữ IPFS, mã hóa AES-256, phân quyền ví MetaMask (ADMIN/QUẢN LÝ/NHẬP LIỆU/NGƯỜI XEM), tài liệu có phiên bản, multi-chữ ký, hạn hiệu lực và thu hồi.',
            'Quy tắc: trả lời tiếng Việt, tối đa ~120 chữ, thân thiện, chính xác. CHỈ dùng thông tin được cung cấp bên dưới để trả lời về tài liệu — không bịa tên file hay địa chỉ ví. File đã mã hóa nên KHÔNG đọc được nội dung, chỉ có metadata. Nếu không đủ thông tin hoặc user cần thao tác nhạy cảm, nói rõ và gợi ý bấm "Gặp hỗ trợ viên".',
            histBlock ? `LỊCH SỬ CHAT:\n${histBlock}` : '',
            `TÀI LIỆU LIÊN QUAN (metadata):\n${docsBlock}`,
            `CÂU HỎI CỦA NGƯỜI DÙNG: ${text}`
        ].filter(Boolean).join('\n\n');
        const res = await Promise.race([
            ai.models.generateContent({ model: 'gemini-flash-lite-latest', contents: prompt }),
            new Promise((_, rej) => setTimeout(() => rej(new Error('Gemini timeout')), AI_TIMEOUT_MS))
        ]);
        return res.text;
    }

    // POST /bot { text, history? } → { type:'answer'|'escalate', answer?, docs? }
    // Giới hạn theo VÍ bổ sung IP limiter ở server.js — mỗi call bot có thể tốn
    // 1 lượt Gemini API nên chặn spam theo danh tính, không chỉ theo IP.
    const botLimiter = rateLimit({
        windowMs: 15 * 60 * 1000, max: 30,
        keyGenerator: (req) => `bot:${req.user.address}`,
        standardHeaders: true, legacyHeaders: false
    });
    router.post('/bot', botLimiter, async (req, res) => {
        try {
            const text = String(req.body?.text || '').trim().slice(0, MAX_LEN);
            if (!text) return res.status(400).json({ success: false, message: 'Tin nhắn trống' });

            // 1) FAQ từ khóa — trả lời ngay, không tốn Gemini
            const faq = matchFaq(text);
            if (faq) {
                if (faq.escalate) return res.json({ success: true, type: 'escalate' });
                return res.json({ success: true, type: 'answer', answer: faq.answer, source: 'faq' });
            }

            const admin = await isAdmin(req);
            const docs = await searchDocs(req, text, admin).catch(() => []);

            // 2) Gemini AI với ngữ cảnh tài liệu
            try {
                const answer = await askGemini(text, docs, req.body?.history, admin);
                if (answer) return res.json({ success: true, type: 'answer', answer, source: 'ai', docs });
            } catch (e) {
                console.warn('[chat-bot] Gemini lỗi:', e.message);
            }

            // 3) Fallback: có kết quả tra cứu → liệt kê; không có → đề nghị gặp admin
            if (docs.length) {
                return res.json({ success: true, type: 'answer', answer: fallbackFromDocs(docs), source: 'search', docs });
            }
            return res.json({ success: true, type: 'escalate' });
        } catch (e) {
            res.status(500).json({ success: false, message: 'Lỗi xử lý câu hỏi' });
        }
    });

    // POST /escalate { text? } — user chủ động gọi admin:
    // lưu câu hỏi vào chat (nếu có text) + báo toàn bộ ADMIN/QUẢN LÝ.
    // Giới hạn theo VÍ — mỗi escalate tạo notification cho toàn bộ staff,
    // spam ở đây = spam chuông thông báo của admin/quản lý.
    const escalateLimiter = rateLimit({
        windowMs: 15 * 60 * 1000, max: 5,
        keyGenerator: (req) => `esc:${req.user.address}`,
        standardHeaders: true, legacyHeaders: false
    });
    router.post('/escalate', escalateLimiter, async (req, res) => {
        try {
            const text = String(req.body?.text || '').trim().slice(0, MAX_LEN);
            await notifyAdmins(req.user.address, text || 'Người dùng yêu cầu gặp hỗ trợ viên');
            res.json({ success: true });
        } catch (e) {
            res.status(500).json({ success: false, message: 'Lỗi chuyển tiếp yêu cầu' });
        }
    });

    return { router, notifyAdmins };
}

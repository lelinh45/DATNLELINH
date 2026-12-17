import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';

import mammoth from 'mammoth';
import multer from 'multer';
import crypto from 'crypto';
import cors from 'cors';
import { ethers } from 'ethers';
import fs from 'fs';
import dotenv from 'dotenv';
import rateLimit from 'express-rate-limit';
import * as diff from 'diff'; 
import { PNG } from 'pngjs'; 
import pixelmatch from 'pixelmatch'; 
import jpeg from 'jpeg-js';
import QRCode from 'qrcode';
import 'dotenv/config';
import axios from 'axios';
import FormData from 'form-data';
import CryptoJS from 'crypto-js';
import mongoose from 'mongoose';
import nodemailer from 'nodemailer';
import Wallet from './models/Wallet.js';
import Batch from './models/Batch.js';
import AuthChallenge from './models/AuthChallenge.js';
import Notification from './models/Notification.js';
import DeviceSession from './models/DeviceSession.js';
import ApiKey from './models/ApiKey.js';
import PartnerDocument from './models/PartnerDocument.js';
import TamperEvent from './models/TamperEvent.js';
import PendingSignature from './models/PendingSignature.js';
import SupportMessage from './models/SupportMessage.js';
import { createChat } from './chat.js';
import { createChatBot } from './bot.js';
import { sealDomain, sealMessage, isValidSealSignature, recoverSealSigner } from './sealVerify.js';
import { analyzeSignatures } from './signatureAnalysis.js';
import { createAuth } from './auth.js';
import { buildVersionChain } from './lineage.js';

// --- BỔ SUNG LỚP 1: Import thư viện AI ---
import { GoogleGenAI } from '@google/genai';

const app = express();
// Tin header X-Forwarded-For của proxy đầu tiên — cần thiết để rate-limit/blacklist nhận đúng IP thật khi chạy sau nginx/reverse proxy
app.set('trust proxy', 1);
const port = process.env.PORT || 3000;

// CORS: chỉ cho phép origin trong allowlist (CORS_ORIGINS) hoặc localhost dev.
// Không dùng wildcard — API giờ mang quyền ghi dữ liệu theo JWT.
const CORS_ORIGINS = (process.env.CORS_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
const corsMw = cors({
    origin: (origin, cb) => {
        if (!origin) return cb(null, true);           // curl/Postman/same-origin không gửi Origin
        if (origin === 'null') return cb(null, true); // frontend mở trực tiếp bằng file://
        if (CORS_ORIGINS.length > 0) return cb(null, CORS_ORIGINS.includes(origin));
        if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return cb(null, true);
        return cb(new Error('CORS bị chặn: ' + origin));
    }
});
// Request same-origin (frontend do chính server này phục vụ qua tunnel/domain)
// không cần CORS — bỏ qua middleware, khỏi phải liệt kê domain tunnel trong .env
app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin) {
        try { if (new URL(origin).host === req.get('host')) return next(); } catch {}
    }
    corsMw(req, res, next);
});
app.use(express.json({ limit: '5mb' }));

// --- BỔ SUNG LỚP 2: Khởi tạo AI & Cấu hình Phòng thủ ---
const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
// Đã gỡ cảnh báo Telegram — thông báo nghiệp vụ nằm trong app (Notification) + OTP qua email
// Ban IP CÓ HẠN (15 phút) thay vì vĩnh viễn — tránh khóa nhầm người dùng hợp lệ sau NAT/proxy chung
const BAN_MS = 15 * 60 * 1000;
const ipBans = new Map(); // ip -> banUntil (timestamp ms)

// Giới hạn kích thước file — memoryStorage nạp vào RAM nên không được để vô hạn
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 25 * 1024 * 1024, files: 1 } // 25MB / 1 file mỗi request
});

// Bọc multer để trả JSON đúng mã lỗi thay vì 500 HTML mặc định của Express
const uploadSingle = (field) => (req, res, next) => {
    upload.single(field)(req, res, (err) => {
        if (err instanceof multer.MulterError) {
            const isSize = err.code === 'LIMIT_FILE_SIZE';
            return res.status(isSize ? 413 : 400).json({
                success: false,
                message: isSize ? 'File vượt quá giới hạn 25MB' : `Upload lỗi: ${err.message}`
            });
        }
        if (err) return res.status(400).json({ success: false, message: `Upload lỗi: ${err.message}` });
        next();
    });
};

// =====================================================================
// QUOTA IPFS THẬT: trần cứng = 1GB gói Pinata free — áp cho TỔNG tài khoản,
// gồm cả file web lẫn file đối tác up qua API key (cùng chung 1 tài khoản Pinata).
// Số dùng thật lấy từ API /data/pinnedUsage của Pinata, không tin client khai.
// =====================================================================
const PINATA_QUOTA_BYTES = 1024 * 1024 * 1024; // 1GB — gói free hiện tại

function sizeStringToMB(s) {
    const n = parseFloat(s);
    if (!isFinite(n) || n <= 0) return 0;
    if (/GB/i.test(s)) return n * 1024;
    if (/KB/i.test(s)) return n / 1024;
    return n; // "x MB" hoặc số bytes nhỏ lẻ coi như MB
}

// Chunk-hash CTPH phía server — phải KHỚP thuật toán computeChunkHashes
// trong assets/js/web3Service.js (rolling checksum, cùng WINDOW/MIN/MAX/TRIG)
// để file up qua cổng đối tác so khớp được với file up qua app chính.
function computeChunkHashesBuffer(buf) {
    const WINDOW = 64, MIN = 4096, MAX = 1 << 18, TRIG = 16383;
    const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    const toHex = d => crypto.createHash('sha256').update(d).digest('hex');
    // File nhỏ hơn MIN: chia cố định 64B/đoạn — phải khớp computeChunkHashes
    // trong web3Service.js (rolling CTPH không cắt được file <4KB).
    if (u8.length < MIN) {
        const small = [];
        for (let s = 0; s < u8.length; s += 64) small.push(toHex(u8.slice(s, s + 64)));
        if (small.length === 0) small.push(toHex(u8));
        return small.slice(0, 5000);
    }
    const hashes = [];
    let rolling = 0, start = 0;
    for (let i = 0; i < u8.length; i++) {
        rolling += u8[i] - (i >= WINDOW ? u8[i - WINDOW] : 0);
        const len = i - start + 1;
        if (len >= MAX || (len >= MIN && (rolling & TRIG) === TRIG)) {
            hashes.push(toHex(u8.slice(start, i + 1)));
            start = i + 1;
        }
    }
    if (start < u8.length || hashes.length === 0) {
        hashes.push(toHex(u8.slice(start)));
    }
    return hashes.slice(0, 5000);
}

async function getIpfsUsageBytes() {
    try {
        const r = await axios.get('https://api.pinata.cloud/data/userPinnedDataTotal', {
            headers: {
                'pinata_api_key': process.env.PINATA_API_KEY,
                'pinata_secret_api_key': process.env.PINATA_API_SECRET,
            }
        });
        return Number(r.data?.pin_size_total) || 0;
    } catch (e) {
        // Pinata API lỗi → fallback cộng kích thước đã ghi trong MongoDB
        console.warn('[QUOTA] Không đọc được pinnedUsage từ Pinata, fallback tính từ DB:', e.message);
        let total = 0;
        const batches = await Batch.find().select('files.fileSize').lean();
        for (const b of batches) for (const f of b.files || []) {
            total += sizeStringToMB(f.fileSize) * 1024 * 1024;
        }
        const pdocs = await PartnerDocument.find().select('fileSize').lean();
        for (const d of pdocs) total += Number(d.fileSize) || 0; // partner lưu bytes thật
        return Math.round(total);
    }
}

// Trả true nếu còn đủ chỗ cho incomingBytes; trả false và đã gửi response 403 nếu hết
async function checkIpfsQuota(res, incomingBytes) {
    try {
        const used = await getIpfsUsageBytes();
        if (used + incomingBytes > PINATA_QUOTA_BYTES) {
            res.status(403).json({
                success: false,
                message: `Hết hạn mức lưu trữ IPFS — tài khoản Pinata đã dùng ${(used / 1048576).toFixed(1)}MB / 1024MB (tổng toàn hệ thống). Cần gỡ file cũ hoặc nâng gói Pinata.`
            });
            return false;
        }
        return true;
    } catch (e) {
        // Không xác định được usage (DB cũng lỗi) → fail-closed, không cho pin mù
        console.error('[QUOTA] Không kiểm tra được dung lượng:', e.message);
        res.status(503).json({ success: false, message: 'Không kiểm tra được hạn mức IPFS — thử lại sau' });
        return false;
    }
}

// Middleware chặn toàn cục các IP đã vào Blacklist (Cơ chế Fail2Ban)
app.use((req, res, next) => {
    const ip = req.ip || req.connection.remoteAddress;
    const until = ipBans.get(ip);
    if (until) {
        if (Date.now() < until) {
            return res.status(403).json({ success: false, message: '🚨 IP tạm bị khóa 15 phút do spam xác thực. Vui lòng thử lại sau.' });
        }
        ipBans.delete(ip); // hết hạn → tự mở
    }
    next();
});

// Giới hạn chung cho toàn bộ API — dashboard poll ~2 req/10s nên phải đủ rộng cho phiên làm việc,
// nhưng vẫn chặn flood. Route nhạy cảm (auth/verify) có limiter riêng chặt hơn.
const apiLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 600, standardHeaders: true, legacyHeaders: false });
app.use('/api/', apiLimiter);

// Chống brute-force challenge/login — chặt hơn limiter chung
const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 30, standardHeaders: true, legacyHeaders: false });
app.use('/api/auth', authLimiter);

const CONTRACT_ADDRESS = process.env.CONTRACT_ADDRESS;
const DOC_ID_RE = /^[\w.\-]{1,300}$/;
const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const provider = new ethers.JsonRpcProvider(process.env.RPC_URL);
// Khai báo trực tiếp ABI để Server độc lập hoàn toàn, không phụ thuộc vào Hardhat
// Contract v2: getDocument trả 11 fields; event DocumentAdded → DocumentAddedV2
// (uploader chuyển từ args[3] sang args[7]).
const abi = [
    "function getDocument(string _documentId) view returns (string fileHash, string ipfsURI, uint256 timestamp, address uploader, bool isRevoked, string revocationReason, string previousDocId, uint256 expiresAt, address[] requiredSigners, uint8 requiredThreshold, bool isSealed)",
    "function getDocIdByHash(address _uploader, string _fileHash) view returns (string)",
    "function getSuccessor(string _documentId) view returns (string)",
    "function userRoles(address) view returns (uint8)",
    "event DocumentAddedV2(string documentId, string fileHash, string ipfsURI, string previousDocId, uint256 expiresAt, address[] requiredSigners, uint8 requiredThreshold, address uploader)"
];

// Contract khởi tạo lười — server vẫn boot được nếu chưa có CONTRACT_ADDRESS
let chainContract = null;
function getChainContract() {
    if (!chainContract) {
        if (!CONTRACT_ADDRESS) throw new Error('Server chưa cấu hình CONTRACT_ADDRESS trong .env');
        chainContract = new ethers.Contract(CONTRACT_ADDRESS, abi, provider);
    }
    return chainContract;
}

// =====================================================================
// XÁC THỰC: MetaMask signature → JWT (role ưu tiên đọc on-chain, DB dự phòng)
// =====================================================================
// Challenge lưu MongoDB — sống qua restart, TTL index tự dọn document hết hạn
const mongoChallengeStore = {
    set: async (address, data) => {
        await AuthChallenge.findOneAndUpdate(
            { address },
            { challenge: data.challenge, expiresAt: new Date(data.expiresAt) },
            { upsert: true }
        );
    },
    get: async (address) => {
        const d = await AuthChallenge.findOne({ address }).lean();
        return d ? { challenge: d.challenge, expiresAt: d.expiresAt.getTime() } : null;
    },
    delete: async (address) => { await AuthChallenge.deleteOne({ address }); },
};

// Mailer gửi OTP duyệt thiết bị mới — chỉ bật khi có SMTP_USER/SMTP_PASS
const mailer = (process.env.SMTP_USER && process.env.SMTP_PASS) ? {
    transport: nodemailer.createTransport({
        host: process.env.SMTP_HOST || 'smtp.gmail.com',
        port: Number(process.env.SMTP_PORT || 465),
        secure: Number(process.env.SMTP_PORT || 465) === 465,
        auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
    }),
    async sendEmailChange(to, code, newEmail) {
        await this.transport.sendMail({
            from: process.env.OTP_FROM || process.env.SMTP_USER,
            to,
            subject: '[BDI] Xac nhan thay doi email lien he vi',
            text: `He thong Blockchain Data Integrity\n\nVi cua ban dang yeu cau doi email lien he sang: ${newEmail}\n\nMa xac nhan: ${code}\nHet han sau 5 phut.\n\nNeu khong phai ban, hay doi mat khau/email va thu hoi moi phien dang nhap ngay.`,
            html: `<p>Ví của bạn đang yêu cầu đổi email liên hệ sang: <b>${newEmail}</b></p><p>Mã xác nhận: <b style="font-size:20px;letter-spacing:4px">${code}</b></p><p>Hết hạn sau 5 phút. Nếu không phải bạn, hãy thu hồi mọi phiên đăng nhập ngay.</p>`
        });
    },
    async sendOtp(to, code, deviceLabel) {
        await this.transport.sendMail({
            from: process.env.OTP_FROM || process.env.SMTP_USER,
            to,
            subject: '[BDI] Ma xac nhan thiet bi dang nhap moi',
            text: `He thong Blockchain Data Integrity\n\nThiet bi "${deviceLabel}" dang cho phe duyet dang nhap vao vi cua ban.\n\nMa OTP: ${code}\nHet han sau 5 phut.\n\nNeu khong phai ban, hay dang nhap tu thiet bi cu va tu choi phien nay.`,
            html: `<p>Thiết bị <b>${deviceLabel}</b> đang chờ phê duyệt đăng nhập vào ví của bạn.</p><p>Mã OTP: <b style="font-size:20px;letter-spacing:4px">${code}</b></p><p>Hết hạn sau 5 phút. Nếu không phải bạn, hãy đăng nhập từ thiết bị cũ và từ chối phiên này.</p>`
        });
    }
} : null;
if (!mailer) console.warn('⚠️  SMTP chưa cấu hình — OTP email tắt, thiết bị mới chỉ duyệt được từ thiết bị cũ.');

const { router: authRouter, requireAuth, requireRole, requireStepUp, getRoleRank, hashOtp, verifyOtpHash } = createAuth({
    walletModel: Wallet,
    jwtSecret: process.env.JWT_SECRET,
    roleProvider: async (addr) => getChainContract().userRoles(addr),
    challengeStore: mongoChallengeStore,
    sessionModel: DeviceSession,
    notificationModel: Notification,
    mailer,
});
app.use('/api/auth', authRouter);
// Chat hỗ trợ user ↔ admin — mọi route đều cần JWT ví đã đăng nhập
const chatBot = createChatBot({
    batchModel: Batch, walletModel: Wallet, notificationModel: Notification,
    requireAuth, getRoleRank, ai
});
app.use('/api/chat', createChat({
    messageModel: SupportMessage, requireAuth, getRoleRank,
    onUserMessage: chatBot.notifyAdmins // tin user đầu tiên chưa đọc → báo ADMIN/QUẢN LÝ
}));
// Bot AI: FAQ + tra cứu tài liệu + Gemini — rate limit riêng vì tốn phí API
const chatBotLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 40, standardHeaders: true, legacyHeaders: false });
app.use('/api/chat/bot', chatBotLimiter);
app.use('/api/chat', chatBot.router);
if (!process.env.JWT_SECRET) {
    console.warn('⚠️  JWT_SECRET chưa được cấu hình trong .env — mọi API xác thực sẽ trả 500 cho tới khi cấu hình.');
}

// Quyền đọc "NGƯỜI XEM": rank on-chain = 0 (không ghi được gì trên chuỗi)
// nhưng DB đánh dấu role NGƯỜI XEM → được xem danh sách, không được ghi API.
const requireViewer = async (req, res, next) => {
    try {
        const rank = await getRoleRank(req.user.address);
        if (rank !== null && rank >= 1) return next();
        const w = await Wallet.findOne({ address: req.user.address }).select('role status').lean();
        if (w && w.role === 'NGƯỜI XEM' && w.status === 'ACTIVE') return next();
        return res.status(403).json({ success: false, message: 'Cần ít nhất quyền Người Xem' });
    } catch (e) {
        res.status(503).json({ success: false, message: 'Không kiểm tra được quyền lúc này' });
    }
};

const ipfsMockStorage = new Map(); 

// =====================================================================
// API 1: UPLOAD (CHỈ LƯU IPFS PINATA - TRẢ ID VỀ CHO FRONTEND KÝ)
// =====================================================================
app.post('/api/upload', requireAuth, requireRole('NHẬP LIỆU'), uploadSingle('document'), async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ success: false, message: 'Vui lòng tải lên tài liệu!' });

        const hash = crypto.createHash('sha256');
        hash.update(req.file.buffer);
        const fileHash = hash.digest('hex');

        // Tên file toàn ký tự lạ → fallback, và cắt dài để docId không vượt giới hạn
        const safeFileName = (req.file.originalname.replace(/[^a-zA-Z0-9.\-_]/g, '') || 'file').substring(0, 100);
        const documentId = `${safeFileName}_${Date.now()}`;

        // Chặn trước khi pin: vượt quota 1GB tổng tài khoản Pinata thì từ chối ngay
        if (!await checkIpfsQuota(res, req.file.size)) return;

        let ipfsCID = "";
        try {
            const formData = new FormData();
            formData.append('file', req.file.buffer, { filename: safeFileName });

            const pinataResponse = await axios.post("https://api.pinata.cloud/pinning/pinFileToIPFS", formData, {
                maxBodyLength: "Infinity",
                headers: {
                    'Content-Type': `multipart/form-data; boundary=${formData._boundary}`,
                    'pinata_api_key': process.env.PINATA_API_KEY,
                    'pinata_secret_api_key': process.env.PINATA_API_SECRET,
                }
            });
            ipfsCID = pinataResponse.data.IpfsHash; 
            console.log(`[IPFS] Tải file lên thành công! CID: ${ipfsCID}`);
        } catch (ipfsErr) {
            const detail = ipfsErr.response?.data?.error?.reason || ipfsErr.response?.data?.error?.details || ipfsErr.message;
            console.error("Lỗi khi tải lên IPFS:", ipfsErr.response ? ipfsErr.response.data : ipfsErr.message);
            return res.status(500).json({ success: false, message: `Lỗi tải lên IPFS: ${detail}` });
        }

        let qrCodeBase64 = '';
        try {
            qrCodeBase64 = await QRCode.toDataURL(documentId, {
                color: { dark: '#000000', light: '#ffffff' }, width: 200, margin: 2
            });
        } catch (qrErr) {
            console.error("Lỗi tạo mã QR:", qrErr);
        }

        res.json({ 
            success: true, 
            message: 'Đã lưu IPFS thành công!', 
            documentId, 
            fileHash, 
            ipfsCID, 
            qrCode: qrCodeBase64 
        });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Lỗi upload', error: error.message });
    }
});

// =====================================================================
// BỔ SUNG LỚP 3: Active Defense - Lá chắn bảo vệ API Verify
// =====================================================================
const verifyLimiter = rateLimit({
    windowMs: 5 * 60 * 1000, // 5 phút
    max: 10, // 10 lần/5 phút — đủ cho giám định hợp lệ, vẫn chặn brute-force
    handler: async (req, res) => {
        const ip = req.ip || req.connection.remoteAddress;
        if (!ipBans.has(ip)) {
            ipBans.set(ip, Date.now() + BAN_MS);
            console.warn(`[SECURITY] IP ${ip} spam /api/verify — tạm khóa 15 phút`);
        }
        res.status(429).json({ success: false, message: "Thao tác quá nhiều. IP đã bị khóa!" });
    }
});

// Tinh chỉnh diff từ-word: cặp (removed + added) liền nhau thường là cùng một
// từ bị sửa ký tự (vd "agmail" → "аgmail" với а Cyrillic). diffChars lại trên
// cặp đó để chỉ tô đúng ký tự khác — báo cáo dễ đọc, thấy ngay chữ nào giả.
function refineWordDiff(parts) {
    const out = [];
    for (let i = 0; i < parts.length; i++) {
        const p = parts[i];
        const n = parts[i + 1];
        if (p.removed && n && n.added) {
            out.push(...diff.diffChars(p.value, n.value));
            i++;
        } else {
            out.push(p);
        }
    }
    return out;
}

// =====================================================================
// API 2: VERIFY (XÁC THỰC & TẢI FILE TỪ IPFS ĐỂ VẼ BẢN ĐỒ NHIỆT)
// =====================================================================
// Gắn verifyLimiter vào API này
// Ghi nhận lần verify phát hiện file giả mạo: lưu TamperEvent (pháp y),
// thông báo chủ tài liệu (nếu doc thuộc PartnerDocument), và bắn webhook
// HMAC-SHA256 tới API key đối tác nếu doc do họ upload.
async function logTamperAttempt(docId, submittedHash, onChainHash, uploader, req) {
    const ev = await TamperEvent.create({
        docId, submittedHash, onChainHash,
        ownerAddress: String(uploader || '').toLowerCase(),
        ip: req.ip, userAgent: String(req.headers['user-agent'] || '').slice(0, 300)
    });

    // Webhook B2B: docId → PartnerDocument → apiKeyId → webhookUrl
    try {
        const pd = await PartnerDocument.findOne({ docId }).select('apiKeyId orgName').lean();
        if (pd && pd.apiKeyId) {
            const key = await ApiKey.findById(pd.apiKeyId).select('webhookUrl').lean();
            if (key && key.webhookUrl) {
                const payload = JSON.stringify({
                    event: 'tamper_attempt', docId,
                    orgName: pd.orgName || '', ownerAddress: ev.ownerAddress,
                    submittedHash, onChainHash,
                    detectedAt: ev.createdAt.toISOString(), ip: ev.ip
                });
                const sig = crypto.createHmac('sha256',
                    String(process.env.MASTER_KEY || process.env.JWT_SECRET || 'dev-master-key')
                ).update(payload).digest('hex');
                await axios.post(key.webhookUrl, payload, {
                    headers: { 'Content-Type': 'application/json', 'X-Signature': 'sha256=' + sig },
                    timeout: 8000
                });
                ev.webhookSent = true;
            }
        }
    } catch (e) {
        console.warn('[WEBHOOK] gửi cảnh báo tamper thất bại:', e.message);
    }
    await ev.save();

    // Thông báo chủ tài liệu (đối tác có thể không có ví — chỉ notify khi uploader là ví user)
    try {
        if (ev.ownerAddress && /^0x[0-9a-fA-F]{40}$/.test(ev.ownerAddress)) {
            await Notification.create({
                address: ev.ownerAddress, type: 'tamper_attempt',
                title: 'Cảnh báo: tài liệu bị giả mạo',
                message: `Có file nộp verify khớp docId ${docId.slice(0, 18)}… nhưng hash khác bản gốc on-chain — dấu hiệu tài liệu bị chỉnh sửa.`,
                meta: { docId }
            });
        }
    } catch (e) {}
}

app.post('/api/verify', verifyLimiter, uploadSingle('document'), async (req, res) => {
    try {
        if (!req.file || !req.body.documentId) return res.status(400).json({ success: false, message: 'Thiếu dữ liệu!' });
        
        const documentId = req.body.documentId;
        if (typeof documentId !== 'string' || !/^[\w.\-]{1,300}$/.test(documentId)) {
            return res.status(400).json({ success: false, message: 'documentId không hợp lệ' });
        }
        const currentBuffer = req.file.buffer; 
        
        const hash = crypto.createHash('sha256');
        hash.update(currentBuffer);
        const currentFileHash = hash.digest('hex');

        // getDocument v2: 11 fields — 6 đầu giữ nguyên thứ tự cũ
        const [originalHash, ipfsURI, timestamp, uploader, isRevoked, revocationReason,
               previousDocId, expiresAt, requiredSigners, requiredThreshold, isSealed] = await getChainContract().getDocument(documentId);

        const isMatch = (currentFileHash === originalHash);
        
        let textDifferences = null;
        let imageDiffBase64 = null;

        // NẾU PHÁT HIỆN GIẢ MẠO, HỆ THỐNG BẮT ĐẦU ĐIỀU TRA
        if (!isMatch) {
            // Nhật ký pháp y + webhook B2B — fire-and-forget, không chặn verify
            logTamperAttempt(documentId, currentFileHash, originalHash, uploader, req).catch(() => {});
            const ipfsCID = ipfsURI.replace('ipfs://', ''); 
            let originalBuffer = null;

            const gateways = [
                `https://gateway.pinata.cloud/ipfs/${ipfsCID}`,
                `https://ipfs.io/ipfs/${ipfsCID}`,
                `https://cloudflare-ipfs.com/ipfs/${ipfsCID}`
            ];

            for (const gateway of gateways) {
                try {
                    console.log(`[IPFS] Đang truy xuất bản gốc qua cổng: ${gateway}`);
                    const ipfsResponse = await axios.get(gateway, { responseType: 'arraybuffer', timeout: 10000 });
                    originalBuffer = Buffer.from(ipfsResponse.data);
                    console.log(`[IPFS] ✅ Tải file thành công từ cổng này!`);
                    break; 
                } catch (downloadErr) {
                    console.log(`[IPFS] ⚠️ Cổng bị nghẽn, đang thử chuyển hướng...`);
                }
            }
            
            if (originalBuffer) {
                // Giải mã AES-256 (In-memory)
                if (req.body.secretKey) {
                    console.log("[AES-256] Đang tiến hành giải mã file từ IPFS...");
                    try {
                        const encryptedText = originalBuffer.toString('utf-8'); 
                        const decryptedBytes = CryptoJS.AES.decrypt(encryptedText, req.body.secretKey);
                        const decryptedBase64 = decryptedBytes.toString(CryptoJS.enc.Utf8);
                        
                        if (!decryptedBase64) {
                            return res.status(400).json({ success: false, message: 'Sai mật khẩu giải mã AES-256!' });
                        }
                        
                        originalBuffer = Buffer.from(decryptedBase64, 'base64');
                        console.log("[AES-256] Giải mã thành công, sẵn sàng đối chiếu!");
                    } catch (error) {
                        console.error("[AES-256] Lỗi giải mã:", error.message);
                        return res.status(400).json({ success: false, message: 'Mật khẩu sai hoặc tệp tin bị hỏng!' });
                    }
                }

                const fileName = req.file.originalname.toLowerCase();

                if (fileName.endsWith('.txt') || fileName.endsWith('.csv')) {
                    const originalContent = originalBuffer.toString('utf8');
                    const currentContent = currentBuffer.toString('utf8');
                    textDifferences = refineWordDiff(diff.diffWords(originalContent, currentContent));
                } 
                else if (fileName.endsWith('.docx')) {
                    try {
                        const originalDocx = await mammoth.extractRawText({ buffer: originalBuffer });
                        const currentDocx = await mammoth.extractRawText({ buffer: currentBuffer });
                        textDifferences = refineWordDiff(diff.diffWords(originalDocx.value, currentDocx.value));
                    } catch (docxErr) {
                        console.error("Lỗi đọc file DOCX:", docxErr);
                    }
                }
                else if (fileName.endsWith('.png') || fileName.endsWith('.jpg') || fileName.endsWith('.jpeg')) {
                    try {
                        let img1, img2, width, height;

                        if (fileName.endsWith('.png')) {
                            img1 = PNG.sync.read(originalBuffer);
                            img2 = PNG.sync.read(currentBuffer);
                            width = img1.width;
                            height = img1.height;
                        } else {
                            img1 = jpeg.decode(originalBuffer, { useTArray: true });
                            img2 = jpeg.decode(currentBuffer, { useTArray: true });
                            width = img1.width;
                            height = img1.height;
                        }

                        if (img1.width !== img2.width || img1.height !== img2.height) {
                            throw new Error(`Kích thước không khớp!`);
                        }

                        const diffImage = new PNG({ width, height });
                        pixelmatch(img1.data, img2.data, diffImage.data, width, height, { threshold: 0.1, diffColor: [255, 0, 0] });

                        const diffBuffer = PNG.sync.write(diffImage);
                        imageDiffBase64 = `data:image/png;base64,${diffBuffer.toString('base64')}`;
                    } catch (err) {
                        console.error("Lỗi phân tích pixel ảnh:", err.message);
                    }
                }
            }
        }

        // =====================================================================
        // BỔ SUNG LỚP 3b: Dò ký tự ngụy trang (homoglyph) trong phần khác biệt —
        // chữ Cyrillic/Greek trông y hệt Latin, ký tự ẩn zero-width, đảo chiều
        // bidi… Không cờ tiếng Việt (dấu nằm ở Latin Extended U+0100–1EFF).
        // =====================================================================
        let anomalies = [];
        if (textDifferences) {
            const SUSPICIOUS = [
                [0x0400, 0x04FF, 'Cyrillic'], [0x0370, 0x03FF, 'Greek'],
                [0x200B, 0x200F, 'ký tự ẩn zero-width'], [0xFEFF, 0xFEFF, 'BOM ẩn'],
                [0x202A, 0x202E, 'ký tự đảo chiều (bidi)'], [0x2060, 0x206F, 'ký tự ẩn'],
                [0xFF00, 0xFF65, 'fullwidth/halfwidth'], [0x0530, 0x058F, 'Armenian'],
                [0x13A0, 0x13FF, 'Cherokee'], [0x2100, 0x214F, 'letterlike giả chữ'],
                [0x1D400, 0x1D7FF, 'ký tự toán giả chữ (math alphanumeric)'],
                [0x0250, 0x02AF, 'ký tự IPA giống chữ Latin'], [0x1D00, 0x1D7F, 'ký tự ngữ âm mở rộng'],
                [0x0590, 0x05FF, 'Hebrew'], [0x10A0, 0x10FF, 'Georgian'],
                [0x2010, 0x2015, 'dấu gạch ngang giả'], [0x2024, 0x2027, 'dấu chấm giả'],
                [0x2032, 0x2033, 'ký tự prime giả nháy'], [0x2044, 0x2044, 'gạch phân số giả'],
                [0x2212, 0x2215, 'dấu toán giả dấu thường'], [0x02BC, 0x02BC, 'nháy đơn giả']
            ];
            const seen = new Set();
            for (const p of textDifferences) {
                if (!p.added && !p.removed) continue;
                for (const ch of p.value) {
                    const cp = ch.codePointAt(0);
                    for (const [lo, hi, name] of SUSPICIOUS) {
                        if (cp >= lo && cp <= hi) {
                            const key = cp + (p.added ? 'a' : 'r');
                            if (!seen.has(key)) {
                                seen.add(key);
                                anomalies.push({
                                    char: ch, code: 'U+' + cp.toString(16).toUpperCase().padStart(4, '0'),
                                    name, inNewFile: !!p.added
                                });
                            }
                            break;
                        }
                    }
                }
            }
        }

        // =====================================================================
        // BỔ SUNG LỚP 4: Tích hợp AI Forensic (Gemini) phân tích rủi ro
        // =====================================================================
        let aiForensicReport = null;

        if (!isMatch && textDifferences && textDifferences.length > 0) {
            try {
                console.log("[AI Forensic] Đang phân tích rủi ro giả mạo...");
                
                // Trích xuất các đoạn bị sửa để gửi cho AI
                const diffSummary = textDifferences
                    .filter(p => p.added || p.removed)
                    .map(p => (p.added ? `Nội dung bị chèn lén: "${p.value.trim()}"` : `Nội dung bị xóa/sửa: "${p.value.trim()}"`))
                    .join(' | ');

                const prompt = `Bạn là một Điều tra viên An ninh số. Dưới đây là phần văn bản bị thay đổi trái phép trong một tài liệu pháp lý: [${diffSummary}]. Hãy viết một Báo cáo Pháp y (Forensic Report) cực kỳ ngắn gọn (dưới 80 chữ) bằng tiếng Việt. Báo cáo cần chỉ rõ nội dung nào bị thay đổi và cảnh báo rủi ro lừa đảo. Không dùng markdown, không có lời chào hỏi.`;

                // Timeout 10s — Gemini chậm/treo không được giữ request verify vô hạn
                const aiResponse = await Promise.race([
                    ai.models.generateContent({
                        model: 'gemini-flash-lite-latest',
                        contents: prompt,
                    }),
                    new Promise((_, reject) => setTimeout(() => reject(new Error('Gemini timeout 10s')), 10000))
                ]);

                aiForensicReport = aiResponse.text;
                console.log("[AI Forensic] Báo cáo hoàn tất:", aiForensicReport);
            } catch (aiError) {
                console.error("[AI Forensic] Lỗi sinh báo cáo:", aiError.message);
                aiForensicReport = "Phát hiện sự thay đổi cấu trúc dữ liệu nghiêm trọng, hệ thống khuyên bạn nên vô hiệu hóa tài liệu này.";
            }
        }

        // Dòng đời phiên bản: tài liệu đã có bản kế nhiệm → cảnh báo "bản cũ"
        // ngay trong kết quả verify. DB lỗi không được chặn verify (chain là nguồn sự thật).
        let supersededBy = null;
        try {
            const succ = await Batch.findOne({ 'files.replacesDocId': documentId }).select('files.$').lean();
            const sf = succ && succ.files && succ.files[0];
            if (sf) supersededBy = { docId: sf.docId, fileName: sf.fileName || '' };
        } catch (_) { /* MongoDB lỗi → verify vẫn trả kết quả on-chain */ }

        res.json({
            success: true,
            isMatch, isRevoked, revocationReason, currentFileHash, originalHash,
            supersededBy,
            differences: textDifferences,
            anomalies,
            imageDiff: imageDiffBase64, 
            aiReport: aiForensicReport, // Bổ sung key này để đẩy lên Frontend
            message: isRevoked ? 'TÀI LIỆU ĐÃ BỊ THU HỒI' : (isMatch ? 'TÀI LIỆU NGUYÊN VẸN' : 'PHÁT HIỆN GIẢ MẠO')
        });

    } catch (error) {
        if (error.message.includes("Khong tim thay tai lieu")) {
            console.log(`[VERIFY] 404 — tài liệu không tồn tại trên chain: ${req.body?.documentId}`);
            return res.status(404).json({ success: false, message: 'Tài liệu không tồn tại trên mạng lưới!' });
        }
        console.error("🚨 LỖI BÊN TRONG CATCH VERIFY:", error);
        res.status(500).json({ success: false, message: 'Lỗi xác thực', error: error.message });
    }
});

// =======================================================
// API TỪ BACKEND CŨ (S2) ĐÃ ĐƯỢC GỘP VÀO S1
// =======================================================
const MONGO_URI = process.env.MONGO_URI || "mongodb://localhost:27017/DataIntegrity"; 
mongoose.connect(MONGO_URI)
    .then(() => console.log('✅ Đã kết nối thành công với MongoDB!'))
    .catch((err) => console.log('❌ Lỗi kết nối Database:', err));

// Hồ sơ của chính mình — ví rank 0 (chờ cấp quyền) vẫn cần đọc/điền alias + liên hệ
app.get('/api/wallets/me', requireAuth, async (req, res) => {
    try {
        const w = await Wallet.findOne({ address: req.user.address }).lean();
        res.json(w || { address: req.user.address });
    } catch (error) {
        res.status(500).json({ message: "Lỗi lấy hồ sơ ví" });
    }
});

// Liên hệ admin — ví bị từ chối cần biết gọi ai. Chỉ lộ alias/email/phone/địa chỉ.
app.get('/api/wallets/admin-contact', requireAuth, async (req, res) => {
    try {
        const w = await Wallet.findOne({ role: 'ADMIN', status: 'ACTIVE' })
            .select('address alias email phone').lean();
        res.json(w || {});
    } catch (e) {
        res.status(500).json({ message: 'Lỗi lấy liên hệ admin' });
    }
});

// Ví đã đăng nhập nhưng quyền on-chain vẫn là 0 — khay "chờ cấp quyền" của ADMIN
app.get('/api/wallets/pending', requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
        const wallets = await Wallet.find({ status: 'ACTIVE', role: { $ne: 'NGƯỜI XEM' } })
            .select('address alias email phone requestedRole lastActive').sort({ lastActive: -1 }).lean();
        // Check rank TRỰC TIẾP trên contract (không qua getRoleRank — fallback DB
        // của nó không dùng được ở đây). RPC lỗi → giữ những ví đã gửi yêu cầu
        // (requestedRole) để khay không trống khi mạng Sepolia chập chờn
        const ranks = await Promise.all(wallets.map(w =>
            getChainContract().userRoles(w.address).then(r => Number(r)).catch(() => null)));
        res.json({ success: true, wallets: wallets.filter((w, i) => ranks[i] === 0 || (ranks[i] === null && !!w.requestedRole)) });
    } catch (e) {
        res.status(500).json({ success: false, message: 'Lỗi lấy danh sách ví chờ duyệt' });
    }
});

// ADMIN từ chối ví đang chờ duyệt — khóa trong DB (hiện "TẠM KHÓA" ở bảng ví),
// ví bên kia thấy trạng thái bị từ chối thay vì chờ mãi
app.post('/api/wallets/reject', requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
        const { address } = req.body || {};
        if (typeof address !== 'string' || !/^0x[a-fA-F0-9]{40}$/.test(address)) {
            return res.status(400).json({ success: false, message: 'Địa chỉ ví không hợp lệ' });
        }
        const target = address.toLowerCase();
        if (target === req.user.address) {
            return res.status(400).json({ success: false, message: 'Không thể từ chối chính ví của mình' });
        }
        const cur = await Wallet.findOne({ address: target }).select('rejectCount').lean();
        if (!cur) return res.status(404).json({ success: false, message: 'Không tìm thấy ví trong hệ thống' });
        // Tích lũy số lần bị từ chối — từ lần thứ 3 trở đi cấm xin lại 30 phút
        // (chống spam khay duyệt); đếm reset về 0 khi ví được cấp quyền
        const newCount = (cur.rejectCount || 0) + 1;
        const blocked = newCount >= 3 ? Date.now() + 30 * 60 * 1000 : 0;
        const w = await Wallet.findOneAndUpdate(
            { address: target },
            { $set: { status: 'REVOKED', rejected: true, rejectCount: newCount, rejectBlockedUntil: blocked } },
            { returnDocument: 'after' }
        );
        try {
            await Notification.create({
                address: target, type: 'system',
                title: 'Yêu cầu cấp quyền bị từ chối',
                message: blocked
                    ? 'Admin đã từ chối cấp quyền cho ví của bạn. Đây là lần từ chối thứ 3 — ví tạm bị khóa chức năng xin cấp quyền trong 30 phút.'
                    : 'Admin đã từ chối cấp quyền cho ví của bạn. Liên hệ quản trị viên nếu cần xem xét lại.',
                meta: { rejectedBy: req.user.address, rejectCount: newCount }
            });
        } catch (e) {}
        res.json({ success: true, message: 'Đã từ chối ví' });
    } catch (e) {
        res.status(500).json({ success: false, message: 'Lỗi khi từ chối ví' });
    }
});

// Danh sách ví toàn hệ thống — chỉ nhân sự đã được cấp quyền (rank >= 1) mới xem
app.get('/api/wallets', requireAuth, requireViewer, async (req, res) => {
    try {
        const wallets = await Wallet.find({ status: { $ne: 'DELETED' } }).lean();
        // Dung lượng thật tính từ DB, không tin số client tự khai qua /wallets/sync
        const batches = await Batch.find().select('uploader files.fileSize').lean();
        const usedByAddr = {};
        for (const b of batches) {
            const u = String(b.uploader || '').toLowerCase();
            for (const f of b.files || []) {
                usedByAddr[u] = (usedByAddr[u] || 0) + sizeStringToMB(f.fileSize);
            }
        }
        for (const w of wallets) {
            w.storageUsed = Number((usedByAddr[String(w.address).toLowerCase()] || 0).toFixed(2));
        }
        // Email/SĐT là dữ liệu liên hệ riêng — chỉ QUẢN LÝ trở lên mới được xem,
        // tài khoản thường vẫn thấy danh sách ví nhưng bị che 2 trường này
        const callerRank = await getRoleRank(req.user.address);
        if (callerRank < 2) {
            for (const w of wallets) { delete w.email; delete w.phone; }
        }
        res.json(wallets);
    } catch (error) {
        res.status(500).json({ message: "Lỗi máy chủ khi lấy dữ liệu ví", error });
    }
});

app.post('/api/wallets/sync', requireAuth, async (req, res) => {
    try {
        const { address, ...updateData } = req.body || {};
        if (typeof address !== 'string' || !/^0x[a-fA-F0-9]{40}$/.test(address)) {
            return res.status(400).json({ success: false, message: "Địa chỉ ví không hợp lệ" });
        }
        const target = address.toLowerCase();
        const isSelf = target === req.user.address;

        // Whitelist field — role/status/storageLimit chỉ ADMIN mới được ghi.
        // storageUsed KHÔNG nhận từ client — server tự tính từ Batch khi GET /api/wallets
        const SELF_FIELDS = ['alias', 'lastActive', 'requestedRole'];
        const ADMIN_FIELDS = ['role', 'status', 'storageLimit'];
        const update = {};
        for (const k of SELF_FIELDS) if (k in updateData) update[k] = updateData[k];
        // requestedRole chỉ nhận 2 giá trị hợp lệ; rỗng → xóa yêu cầu
        if ('requestedRole' in update) {
            if (update.requestedRole === '' || update.requestedRole === null) update.requestedRole = null;
            else if (!['NHẬP LIỆU', 'QUẢN LÝ', 'NGƯỜI XEM'].includes(update.requestedRole)) delete update.requestedRole;
        }

        const wantsAdminFields = Object.keys(updateData).some(k => ADMIN_FIELDS.includes(k));
        if (!isSelf || wantsAdminFields) {
            const callerRank = await getRoleRank(req.user.address);
            if (callerRank < 3) {
                return res.status(403).json({ success: false, message: 'Chỉ Admin mới được đồng bộ ví người khác hoặc thay đổi quyền' });
            }
            for (const k of ADMIN_FIELDS) if (k in updateData) update[k] = updateData[k];
            // Admin ghi role = quyền đã được duyệt chính thức → đánh dấu tin cậy
            // cho fallback RPC + xóa luôn yêu cầu chờ duyệt (đã xử xong)
            if ('role' in updateData) {
                update.roleGranted = true;
                update.requestedRole = null;
                // Được duyệt → xóa sạch dấu vết từ chối cũ (cờ + tích lũy + cấm 30p)
                update.rejected = false;
                update.rejectCount = 0;
                update.rejectBlockedUntil = 0;
            }
        }

        // Cần đọc doc hiện tại khi ví tự khai thông tin — dùng cho 2 check dưới
        let curDoc = null;
        if (isSelf && ('alias' in update || 'requestedRole' in update)) {
            curDoc = await Wallet.findOne({ address: target }).select('alias email phone status rejected role roleGranted rejectCount rejectBlockedUntil').lean();
        }

        // Ví tự đề nghị quyền phải khai đủ Tên + Email + SĐT — thiếu 1 trường
        // thì không tính là "xin duyệt" (bypass frontend gọi API cũng bị chặn)
        if (isSelf && 'requestedRole' in update && update.requestedRole) {
            const merged = { ...(curDoc || {}), ...update };
            if (!merged.alias || !merged.email || !merged.phone) {
                return res.status(400).json({ success: false, message: 'Vui lòng khai đủ Tên, Email và Số điện thoại trước khi xin cấp quyền' });
            }
        }

        // Ví bị từ chối ≥3 lần đang trong 30 phút cấm — chặn mọi yêu cầu xin lại
        // (kể cả bypass frontend gọi thẳng API)
        if (isSelf && curDoc && curDoc.status === 'REVOKED' && curDoc.rejected === true
            && (curDoc.rejectBlockedUntil || 0) > Date.now()) {
            const mins = Math.ceil((curDoc.rejectBlockedUntil - Date.now()) / 60000);
            return res.status(429).json({ success: false, message: `Ví này đã bị từ chối cấp quyền 3 lần — tạm khóa xin quyền, thử lại sau ~${mins} phút.` });
        }

        // Ví bị từ chối/bị đè BỊ KHÓA nhầm mà CHƯA từng được cấp (roleGranted=false),
        // hoặc bị Admin XÓA (status DELETED) — tự khai lại thông tin → cho quay lại
        // khay chờ duyệt. Ví ĐÃ TỪNG được quản lý (roleGranted=true, kể cả khi đang
        // mang cờ rejected cũ) KHÔNG được tự mở — chỉ Admin mở khóa, nếu không thao
        // tác Khóa/Từ chối mất ý nghĩa.
        // CHỈ hồi sinh khi ví chủ động XIN QUYỀN LẠI (requestedRole truthy trong
        // payload) — sync alias/lastActive thường KHÔNG được mở khóa, nếu không
        // mọi lần ví cập nhật biệt danh là "từ chối" bị xóa → ví tự quay lại khay.
        const isReapply = isSelf && 'requestedRole' in update && !!update.requestedRole;
        if (curDoc && isReapply && ((curDoc.status === 'REVOKED' && curDoc.roleGranted !== true && (curDoc.rejected === true || curDoc.role === 'BỊ KHÓA')) || curDoc.status === 'DELETED')) {
            update.status = 'ACTIVE';
            update.rejected = false;
            if (curDoc.role === 'BỊ KHÓA' || curDoc.role === 'ĐÃ XÓA') update.role = 'NHẬP LIỆU';
            // Ví bị xóa quay lại = người xin mới — xóa sạch tích lũy từ chối/cấm
            // (nếu giữ nguyên, check chặn 30p ở trên bị nhảy qua vì status ≠ REVOKED)
            // và xóa cờ roleGranted cũ — nếu không, fallback quyền khi RPC lỗi
            // sẽ đọc role mặc định thành rank 1 → lỗ hổng leo quyền cho ví chờ duyệt
            if (curDoc.status === 'DELETED') {
                update.rejectCount = 0;
                update.rejectBlockedUntil = 0;
                update.roleGranted = false;
            }
        }

        const updatedWallet = await Wallet.findOneAndUpdate(
            { address: target },
            { $set: update },
            { returnDocument: 'after', upsert: true, runValidators: true }
        );

        // Ví tự gửi yêu cầu cấp quyền (requestedRole mới/đổi, đã qua check đủ
        // Tên+Email+SĐT ở trên) → báo mọi ADMIN. Đây là thời điểm "có người
        // thật sự xin duyệt", khác với login trần không kèm thông tin.
        if (isSelf && update.requestedRole && curDoc?.requestedRole !== update.requestedRole) {
            try {
                const merged = { ...(curDoc || {}), ...update };
                const admins = await Wallet.find({ role: 'ADMIN', status: 'ACTIVE' }).select('address').lean();
                for (const a of admins) {
                    await Notification.create({
                        address: a.address, type: 'role_request',
                        title: `Yêu cầu cấp quyền: ${update.requestedRole}`,
                        message: `Ví ${target}${merged.alias ? ` — ${merged.alias}` : ''} xin quyền ${update.requestedRole}. Vào Quản Lý Quyền Ví để duyệt.`,
                        meta: { wallet: target, requestedRole: update.requestedRole }
                    });
                }
            } catch (e) { console.warn('[WALLET] Lỗi báo yêu cầu cấp quyền:', e.message); }
        }
        res.json(updatedWallet);
    } catch (error) {
        if (error.name === 'ValidationError') return res.status(400).json({ success: false, message: error.message });
        res.status(500).json({ success: false, message: "Lỗi khi đồng bộ ví vào Database" });
    }
});

// Đăng ký/đổi email + SĐT chủ ví — email nhận OTP duyệt thiết bị mới.
// requireStepUp: bắt ký MetaMask lại — kẻ mượn session không đổi được email cứu hộ.
// Nếu ví ĐÃ có email: email mới chỉ vào pendingEmail + mã 6 số gửi về email CŨ;
// chỉ /api/wallets/email/confirm với mã đúng mới chuyển thật. Không có email cũ
// (đăng ký lần đầu) hoặc SMTP chết → áp dụng trực tiếp (chữ ký đã là đủ bằng chứng).
const EMAIL_CHANGE_TTL_MS = 5 * 60 * 1000;
const EMAIL_CHANGE_MAX_ATTEMPTS = 5;
app.post('/api/wallets/email', requireAuth, requireStepUp, async (req, res) => {
    try {
        const { email, phone } = req.body || {};
        const $set = {};
        if (email !== undefined) {
            if (typeof email !== 'string' || !/^[^\s@]{1,64}@[^\s@]{1,190}$/.test(email.trim()) || email.length > 254) {
                return res.status(400).json({ success: false, message: 'Email không hợp lệ' });
            }
            $set.email = email.trim().toLowerCase();
        }
        if (phone !== undefined) {
            const p = String(phone).trim();
            if (!/^\+?[\d\s-]{8,15}$/.test(p)) {
                return res.status(400).json({ success: false, message: 'Số điện thoại không hợp lệ' });
            }
            $set.phone = p;
        }
        if (Object.keys($set).length === 0) {
            return res.status(400).json({ success: false, message: 'Không có dữ liệu để lưu' });
        }

        const w = await Wallet.findOneAndUpdate(
            { address: req.user.address },
            { $setOnInsert: { address: req.user.address } },
            { upsert: true, returnDocument: 'after' }
        );

        // SĐT áp dụng ngay — không nằm trong đường cứu OTP nên không cần xác nhận
        if ($set.phone !== undefined) {
            w.phone = $set.phone;
        }

        // Email chỉ đổi khi khác email hiện tại
        const newEmail = $set.email;
        if (newEmail !== undefined && newEmail !== (w.email || '')) {
            if (w.email && mailer && mailer.sendEmailChange) {
                // Có email cũ → gửi mã xác nhận về email CŨ, chờ /confirm
                const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
                w.pendingEmail = newEmail;
                w.emailChangeHash = await hashOtp(code);
                w.emailChangeExpires = Date.now() + EMAIL_CHANGE_TTL_MS;
                w.emailChangeAttempts = 0;
                await w.save();
                await mailer.sendEmailChange(w.email, code, newEmail);
                try {
                    await Notification.create({
                        address: req.user.address, type: 'email_change',
                        title: 'Yêu cầu thay đổi email liên hệ',
                        message: `Có yêu cầu đổi email ví sang "${newEmail}". Mã xác nhận đã gửi về email hiện tại (${w.email.replace(/^(.{2}).+(@.+)$/, '$1***$2')}). Nếu không phải bạn, hãy thu hồi mọi phiên đăng nhập ngay.`,
                    });
                } catch (e) {}
                return res.json({
                    success: true, pending: true,
                    maskedEmail: w.email.replace(/^(.{2}).+(@.+)$/, '$1***$2'),
                    message: 'Đã gửi mã xác nhận về email hiện tại — nhập mã để hoàn tất đổi email'
                });
            }
            // Không có email cũ (đăng ký lần đầu) hoặc SMTP chết → áp dụng trực tiếp
            w.email = newEmail;
            w.pendingEmail = ''; w.emailChangeHash = ''; w.emailChangeExpires = 0; w.emailChangeAttempts = 0;
        }
        await w.save();
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ success: false, message: 'Lỗi lưu thông tin liên hệ' });
    }
});

// Bước 2 đổi email: nhập mã 6 số đã gửi về email CŨ → chuyển email thật
app.post('/api/wallets/email/confirm', requireAuth, async (req, res) => {
    try {
        const { code } = req.body || {};
        if (typeof code !== 'string') {
            return res.status(400).json({ success: false, message: 'Thiếu mã xác nhận' });
        }
        const w = await Wallet.findOne({ address: req.user.address });
        if (!w || !w.pendingEmail || !w.emailChangeHash || w.emailChangeExpires < Date.now()) {
            return res.status(400).json({ success: false, message: 'Không có yêu cầu đổi email hoặc mã đã hết hạn' });
        }
        if ((w.emailChangeAttempts || 0) >= EMAIL_CHANGE_MAX_ATTEMPTS) {
            return res.status(429).json({ success: false, message: 'Nhập sai quá nhiều lần — hãy yêu cầu đổi lại' });
        }
        if (!await verifyOtpHash(code, w.emailChangeHash)) {
            w.emailChangeAttempts = (w.emailChangeAttempts || 0) + 1;
            await w.save();
            return res.status(401).json({ success: false, message: 'Mã xác nhận không đúng' });
        }
        const oldMasked = (w.email || '').replace(/^(.{2}).+(@.+)$/, '$1***$2');
        w.email = w.pendingEmail;
        w.pendingEmail = ''; w.emailChangeHash = ''; w.emailChangeExpires = 0; w.emailChangeAttempts = 0;
        await w.save();
        try {
            await Notification.create({
                address: req.user.address, type: 'email_change',
                title: 'Email liên hệ đã thay đổi',
                message: `Email ví đã đổi từ ${oldMasked} sang ${w.email.replace(/^(.{2}).+(@.+)$/, '$1***$2')}. Nếu không phải bạn, hãy thu hồi mọi phiên đăng nhập ngay.`,
            });
        } catch (e) {}
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ success: false, message: 'Lỗi xác nhận đổi email' });
    }
});

// =====================================================================
// KHÓA GIẢI MÃ FILE (KEY ESCROW): bọc AES key của user bằng MASTER_KEY
// trước khi ghi Mongo — DB rò rỉ cũng không lộ plaintext key.
// =====================================================================
const masterKeyBytes = crypto.createHash('sha256')
    .update(String(process.env.MASTER_KEY || process.env.JWT_SECRET || 'dev-master-key'))
    .digest();

function wrapKey(plain) {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', masterKeyBytes, iv);
    const enc = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
    return `${iv.toString('hex')}:${enc.toString('hex')}:${c.getAuthTag().toString('hex')}`;
}
function unwrapKey(blob) {
    try {
        const [ivH, dataH, tagH] = String(blob).split(':');
        const d = crypto.createDecipheriv('aes-256-gcm', masterKeyBytes, Buffer.from(ivH, 'hex'));
        d.setAuthTag(Buffer.from(tagH, 'hex'));
        return Buffer.concat([d.update(Buffer.from(dataH, 'hex')), d.final()]).toString('utf8');
    } catch { return null; }
}

// Danh mục tài liệu toàn hệ thống — chỉ nhân sự được cấp quyền mới đọc;
// khách rank 0 có JWT nhưng gọi thẳng bằng DevTools cũng bị 403
app.get('/api/batches', requireAuth, requireViewer, async (req, res) => {
    try {
        const batches = await Batch.find();
        res.json(batches);
    } catch (error) {
        res.status(500).json({ message: "Lỗi lấy dữ liệu lô" });
    }
});

app.post('/api/batches', requireAuth, requireRole('NHẬP LIỆU'), async (req, res) => {
    try {
        const { batchId, merkleRoot, ipfsCID, txHash, files } = req.body || {};
        if (typeof batchId !== 'string' || !batchId.trim()) {
            return res.status(400).json({ success: false, message: 'Thiếu batchId hợp lệ' });
        }
        // Whitelist từng field của file — chặn client nhúng sẵn isRevoked/revokedBy giả
        const safeFiles = Array.isArray(files) ? files.map(f => ({
            docId: f && f.docId, fileHash: f && f.fileHash, ipfsCID: f && f.ipfsCID,
            fileName: f && f.fileName, fileSize: f && f.fileSize, qrCode: f && f.qrCode,
            // liên kết dòng đời: chỉ nhận docId hợp lệ, quyền sở hữu kiểm tra bên dưới
            replacesDocId: (f && typeof f.replacesDocId === 'string' && /^[\w.\-]{1,300}$/.test(f.replacesDocId)) ? f.replacesDocId : undefined,
            // Contract v2: previousDocId on-chain (đã qua validate phía client + contract tự chặn sai)
            previousDocId: (f && typeof f.previousDocId === 'string' && /^[\w.\-]{1,300}$/.test(f.previousDocId)) ? f.previousDocId : undefined,
            // Contract v2: hạn hiệu lực epoch giây — chỉ nhận số nguyên >= 0
            expiresAt: (f && Number.isFinite(Number(f.expiresAt)) && Number(f.expiresAt) >= 0) ? Math.floor(Number(f.expiresAt)) : undefined,
            // Multi-sig (contract v2): chỉ metadata — chữ ký thật vẫn verify on-chain,
            // các field này chỉ để UI biết doc nào đang CHỜ KÝ. Cap 20 khớp contract.
            requiredSigners: Array.isArray(f && f.requiredSigners)
                ? f.requiredSigners.filter(a => typeof a === 'string' && ADDR_RE.test(a)).slice(0, 20).map(a => a.toLowerCase())
                : undefined,
            requiredThreshold: (f && Number.isInteger(Number(f.requiredThreshold)) && Number(f.requiredThreshold) >= 0 && Number(f.requiredThreshold) <= 20) ? Number(f.requiredThreshold) : undefined,
            visibility: ['public', 'private'].includes(f && f.visibility) ? f.visibility : 'private',
            // fuzzy hash theo đoạn — chỉ nhận mảng hex 64 ký tự, chặn payload rác
            chunkHashes: Array.isArray(f && f.chunkHashes)
                ? f.chunkHashes.filter(h => typeof h === 'string' && /^[a-f0-9]{64}$/i.test(h)).slice(0, 5000)
                : undefined,
            // AES key do user nhập — bọc bằng MASTER_KEY trước khi ghi DB.
            // selfCustody=true → client chủ động KHÔNG gửi encKey (server không escrow)
            selfCustody: !!(f && f.selfCustody),
            encKey: f && f.encKey ? wrapKey(f.encKey) : undefined
        })) : [];
        // Liên kết phiên bản: docId bị thay thế phải tồn tại VÀ do chính ví này upload
        // — không cho phép gắn dòng đời vào tài liệu của người khác.
        const linkIds = [...new Set(safeFiles.map(f => f.replacesDocId).filter(Boolean))];
        for (const pid of linkIds) {
            const prev = await Batch.findOne({ uploader: req.user.address, 'files.docId': pid }).select('_id');
            if (!prev) {
                return res.status(400).json({ success: false, message: `Tài liệu bị thay thế (${pid}) không tồn tại hoặc không thuộc ví của bạn` });
            }
        }
        // Retry an toàn: batchId đã tồn tại (VD: bản ghi phục hồi từ manifest
        // thiếu encKey) → merge field CÒN THIẾU của file trùng docId thay vì 409.
        // Không ghi đè dữ liệu có sẵn — chỉ bổ sung chỗ trống
        const existing = await Batch.findOne({ batchId });
        if (existing) {
            let changed = false;
            // Bản ghi phục hồi có thể thiếu chủ sở hữu — khi chủ ví thật retry
            // lô mồ côi, gán lại theo chủ JWT
            if (!existing.uploader || existing.uploader === 'unknown') {
                existing.uploader = req.user.address; changed = true;
            }
            for (const nf of safeFiles) {
                const ef = existing.files.find(x => x.docId === nf.docId);
                if (!ef) { existing.files.push(nf); changed = true; continue; }
                for (const k of ['fileHash', 'ipfsCID', 'fileName', 'fileSize', 'qrCode', 'visibility', 'encKey', 'chunkHashes', 'replacesDocId', 'previousDocId', 'expiresAt', 'selfCustody', 'requiredSigners', 'requiredThreshold']) {
                    if (!ef[k] && nf[k]) { ef[k] = nf[k]; changed = true; }
                }
            }
            if (changed) await existing.save();
            return res.json({ success: true, merged: changed, batch: existing });
        }
        const newBatch = new Batch({
            batchId, merkleRoot, ipfsCID, txHash, files: safeFiles,
            uploader: req.user.address // lấy từ JWT — chống giả mạo uploader
        });
        await newBatch.save();
        res.status(201).json(newBatch);
    } catch (error) {
        if (error.code === 11000) return res.status(409).json({ success: false, message: 'batchId đã tồn tại' });
        if (error.name === 'ValidationError') return res.status(400).json({ success: false, message: error.message });
        res.status(500).json({ success: false, message: "Lỗi lưu lô mới" });
    }
});

// Tra cứu tài liệu theo hash nội dung / tên file — public (hash và docId vốn
// đã public trong sự kiện DocumentAddedV2 trên chuỗi). Phục vụ verify không cần
// gõ mã: thả file → băm → tra → tự biết tài liệu nào đang được đối chiếu.
app.get('/api/documents/lookup', async (req, res) => {
    try {
        const hash = String(req.query.hash || '').toLowerCase();
        const name = String(req.query.name || '').trim().toLowerCase();
        if (hash && !/^[a-f0-9]{64}$/.test(hash)) {
            return res.status(400).json({ success: false, message: 'hash không hợp lệ' });
        }
        if (!hash && !name) return res.status(400).json({ success: false, message: 'Thiếu tham số tra cứu' });
        if (name.length > 200) return res.status(400).json({ success: false, message: 'name quá dài' });

        const pick = (f, uploader) => ({
            docId: f.docId, fileName: f.fileName || '', uploader: uploader || '',
            isRevoked: !!f.isRevoked, revocationReason: f.revocationReason || '',
            // Contract v2 metadata (snapshot lúc upload — trạng thái sealed thật
            // chỉ đọc on-chain qua nút "Kiểm chứng on-chain")
            expiresAt: Number(f.expiresAt) || 0,
            requiredThreshold: Number(f.requiredThreshold) || 0,
            signerCount: Array.isArray(f.requiredSigners) ? f.requiredSigners.length : 0
        });
        // Tài liệu đối tác (up qua /api/v1 bằng API key) cũng phải tra được —
        // trước đây lookup chỉ tìm Batch nên file đối tác "vô hình" khi verify.
        const pickPartner = d => ({
            docId: d.docId, fileName: d.fileName || '', uploader: d.orgName || '',
            orgName: d.orgName || '', isPartner: true, isSharedRef: !!d.isSharedRef,
            isRevoked: !!d.isRevoked, revocationReason: d.revocationReason || ''
        });
        const byHash = [], byName = [];

        if (hash) {
            const batches = await Batch.find({ 'files.fileHash': hash }).select('uploader files').lean();
            for (const b of batches) for (const f of b.files) {
                if ((f.fileHash || '').toLowerCase() === hash) byHash.push(pick(f, b.uploader));
            }
            const partners = await PartnerDocument.find({ fileHash: hash })
                .select('docId fileName orgName isRevoked revocationReason isSharedRef').lean();
            for (const d of partners) byHash.push(pickPartner(d));
        }
        // Chỉ tra theo tên khi hash không khớp — phục vụ phát hiện file bị sửa
        const bySimilar = [];
        if (name && byHash.length === 0) {
            const escRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const re = new RegExp('^' + escRe(name) + '$', 'i');           // khớp tên file đúng
            const reDoc = new RegExp('^' + escRe(name) + '_\\d+', 'i');    // khớp docId dạng ten_<epoch>
            // Tên tương tự: tách token ≥4 ký tự từ phần thân (bỏ đuôi mở rộng) —
            // bắt được cả trường hợp đổi tên kiểu "bao_cao.docx" → "bao_cao_v2.docx"
            const tokens = name.replace(/\.[^.]+$/, '').split(/[._\-\s]+/).filter(t => t.length >= 4).map(escRe);
            const tokenRes = tokens.map(t => new RegExp(t, 'i'));
            const orClauses = [{ 'files.fileName': re }, { 'files.docId': re }, { 'files.docId': reDoc }];
            for (const tr of tokenRes) {
                orClauses.push({ 'files.fileName': tr }, { 'files.docId': tr });
            }
            const batches = await Batch.find({ $or: orClauses }).select('uploader files').limit(30).lean();
            for (const b of batches) for (const f of b.files) {
                const dl = (f.docId || '').toLowerCase();
                const fl = (f.fileName || '').toLowerCase();
                const base = dl.replace(/_\d+$/, '');
                if (fl === name || dl === name || base === name) {
                    byName.push(pick(f, b.uploader));
                    if (byName.length >= 10) break;
                } else if (tokenRes.some(tr => tr.test(fl) || tr.test(base))) {
                    bySimilar.push(pick(f, b.uploader));
                    if (bySimilar.length >= 10) break;
                }
            }
            // Cùng logic tên cho tài liệu đối tác — field nằm top-level
            // (fileName/docId) chứ không lồng trong files[] như Batch.
            const pOr = [
                { fileName: re }, { docId: re }, { docId: reDoc },
                ...tokenRes.flatMap(tr => [{ fileName: tr }, { docId: tr }])
            ];
            const partners = await PartnerDocument.find({ $or: pOr })
                .select('docId fileName orgName isRevoked revocationReason isSharedRef')
                .limit(20).lean();
            for (const d of partners) {
                const dl = (d.docId || '').toLowerCase();
                const fl = (d.fileName || '').toLowerCase();
                const base = dl.replace(/_\d+$/, '');
                const hit = pickPartner(d);
                if (fl === name || dl === name || base === name) byName.push(hit);
                else if (tokenRes.some(tr => tr.test(fl) || tr.test(base))) bySimilar.push(hit);
                if (byName.length + bySimilar.length >= 20) break;
            }
        }
        // Bổ sung thông tin "đã có bản mới" — bản kế nhiệm có thể nằm ở batch
        // KHÁC (mỗi lần upload tạo batch mới) nên phải truy replacesDocId
        // theo chuỗi, giới hạn 10 bước chống vòng lặp dữ liệu xấu.
        const allDocs = [...byHash, ...byName, ...bySimilar];
        const uniqIds = [...new Set(allDocs.map(f => f.docId).filter(Boolean))];
        const latestMap = {};
        for (const id of uniqIds) {
            let cur = id; const seen = new Set([id]);
            for (let hop = 0; hop < 10; hop++) {
                const nb = await Batch.findOne({ 'files.replacesDocId': cur }).select('files').lean();
                const nxt = nb && (nb.files || []).find(f => f.replacesDocId === cur);
                if (!nxt || !nxt.docId || seen.has(nxt.docId)) break;
                seen.add(nxt.docId); cur = nxt.docId;
            }
            latestMap[id] = cur;
        }
        for (const f of allDocs) {
            f.hasNewer = latestMap[f.docId] && latestMap[f.docId] !== f.docId;
            f.latestDocId = latestMap[f.docId] || f.docId;
        }

        res.json({ success: true, byHash, byName, bySimilar });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Lỗi tra cứu tài liệu' });
    }
});

// Tìm tài liệu có NỘI DUNG tương tự — public. So tập chunk-hash (CTPH-style,
// ranh giới đoạn theo nội dung) của file cần kiểm tra với tập đã lưu:
// file chỉ bị sửa một đoạn vẫn trùng phần lớn chunk → gợi ý bản gốc kèm % giống.
app.post('/api/documents/lookup-similar', async (req, res) => {
    try {
        const chunks = Array.isArray(req.body && req.body.chunks) ? req.body.chunks : null;
        if (!chunks || chunks.length === 0 || chunks.length > 10000) {
            return res.status(400).json({ success: false, message: 'chunks không hợp lệ' });
        }
        const probe = new Set();
        for (const c of chunks) {
            if (typeof c !== 'string' || !/^[a-f0-9]{64}$/i.test(c)) {
                return res.status(400).json({ success: false, message: 'chunks chứa hash không hợp lệ' });
            }
            probe.add(c.toLowerCase());
        }

        const scoreDoc = (f, uploader, extra) => {
            const stored = f.chunkHashes || [];
            if (!stored.length) return null;
            const st = new Set(stored.map(h => String(h).toLowerCase()));
            let shared = 0;
            for (const h of probe) if (st.has(h)) shared++;
            // Độ tương đồng = tỉ lệ chunk trùng trên tập lớn hơn
            const score = shared / Math.max(probe.size, st.size);
            if (score < 0.4) return null;
            return {
                docId: f.docId, fileName: f.fileName || '', uploader: uploader || '',
                isRevoked: !!f.isRevoked, revocationReason: f.revocationReason || '',
                score: Math.round(score * 100), ...(extra || {})
            };
        };

        const candidates = await Batch.find({ 'files.chunkHashes': { $in: [...probe] } })
            .select('uploader files').limit(50).lean();
        const matches = [];
        for (const b of candidates) for (const f of b.files) {
            const m = scoreDoc(f, b.uploader);
            if (m) matches.push(m);
        }
        // Tài liệu đối tác cũng lưu chunkHashes → so được nội dung tương tự
        const pCandidates = await PartnerDocument.find({ chunkHashes: { $in: [...probe] } })
            .select('docId fileName orgName isRevoked revocationReason isSharedRef chunkHashes').limit(50).lean();
        for (const d of pCandidates) {
            const m = scoreDoc(d, d.orgName, { orgName: d.orgName || '', isPartner: true, isSharedRef: !!d.isSharedRef });
            if (m) matches.push(m);
        }
        matches.sort((a, b) => b.score - a.score);
        res.json({ success: true, matches: matches.slice(0, 10) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Lỗi tra cứu tương tự' });
    }
});

// Trạng thái thu hồi theo MongoDB — public (thông tin này đã public trên chain)
// để verify đối chiếu 2 nguồn, bắt được cả bản ghi thu hồi off-chain cũ.
app.get('/api/documents/:docId/status', requireAuth, async (req, res) => {
    try {
        const docId = req.params.docId;
        if (!/^[\w.\-]{1,300}$/.test(docId)) {
            return res.status(400).json({ success: false, message: 'docId không hợp lệ' });
        }
        const batch = await Batch.findOne({ "files.docId": docId }).lean();
        const file = batch && batch.files.find(f => f.docId === docId);
        // Fallback sang tài liệu đối tác — trước đây status "mù" với
        // PartnerDocument nên verify file đối tác không thấy trạng thái thu hồi.
        const pdoc = file ? null : await PartnerDocument.findOne({ docId })
            .select('isRevoked revocationReason orgName').lean();
        res.json({
            success: true,
            isRevoked: !!(file ? file.isRevoked : (pdoc && pdoc.isRevoked)),
            revocationReason: file ? (file.revocationReason || '') : (pdoc ? (pdoc.revocationReason || '') : null),
            visibility: (file && file.visibility) || 'private',
            uploader: batch ? (batch.uploader || '') : (pdoc ? (pdoc.orgName || '') : '')
        });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Lỗi truy vấn trạng thái' });
    }
});

// =====================================================================
// MULTI-SIG: gom chữ ký EIP-712 "DocumentSeal" cho doc PENDING (contract v2)
// Lưu trên MongoDB (PendingSignature); khi đủ requiredThreshold client tự
// gọi sealDocumentOnChain — contract mới là bên quyết định sealed.
// Contract chưa deploy → getDocument revert → endpoint trả lỗi rõ ràng,
// phần validate format/quyền/duplicate vẫn chạy được độc lập chain.
// =====================================================================
const sigLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 120, standardHeaders: true, legacyHeaders: false });

// Đọc doc on-chain dạng object — dùng chung cho POST/GET signature.
async function getSealDocOnChain(docId) {
    const d = await getChainContract().getDocument(docId);
    return {
        fileHash: String(d[0] || ''),
        ipfsURI: String(d[1] || ''),
        timestamp: Number(d[2] || 0),
        uploader: String(d[3] || ''),
        isRevoked: !!d[4],
        previousDocId: String(d[6] || ''),
        expiresAt: d[7],
        requiredSigners: Array.isArray(d[8]) ? d[8].map(String) : [],
        requiredThreshold: Number(d[9] || 0),
        isSealed: !!d[10]
    };
}

// Nộp 1 chữ ký EIP-712. Người nộp phải là CHÍNH signer đó:
// signerAddress == địa chỉ ví trong JWT, và ecrecover phải ra đúng địa chỉ đó.
app.post('/api/documents/:docId/signature', sigLimiter, requireAuth, async (req, res) => {
    try {
        const docId = String(req.params.docId || '');
        if (!DOC_ID_RE.test(docId)) {
            return res.status(400).json({ success: false, message: 'docId không hợp lệ' });
        }
        const { signature, signerAddress } = req.body || {};
        if (!ADDR_RE.test(String(signerAddress || ''))) {
            return res.status(400).json({ success: false, message: 'signerAddress không hợp lệ' });
        }
        const signerLc = String(signerAddress).toLowerCase();
        // Chỉ được nộp chữ ký của chính ví đang đăng nhập — không nhận chữ ký hộ người khác
        if (signerLc !== String(req.user.address || '').toLowerCase()) {
            return res.status(403).json({ success: false, message: 'Chỉ được nộp chữ ký của ví đang đăng nhập' });
        }
        if (!isValidSealSignature(signature)) {
            return res.status(400).json({ success: false, message: 'Chữ ký phải là ECDSA 65-byte (0x + 130 ký tự hex)' });
        }

        // Trạng thái doc phải đọc từ chain — client không được tự khai
        let doc;
        try {
            doc = await getSealDocOnChain(docId);
        } catch (e) {
            const msg = String(e?.shortMessage || e?.message || e);
            if (/not found|khong ton tai|NON_EXISTENT|execution reverted/i.test(msg) || /revert/i.test(msg)) {
                return res.status(404).json({ success: false, message: 'Tài liệu không tồn tại trên chuỗi' });
            }
            return res.status(502).json({ success: false, message: 'Không đọc được trạng thái tài liệu trên chuỗi' });
        }
        if (!doc.timestamp) {
            return res.status(404).json({ success: false, message: 'Tài liệu không tồn tại trên chuỗi' });
        }
        if (doc.isSealed) {
            return res.status(409).json({ success: false, message: 'Tài liệu đã được đóng dấu (sealed)' });
        }
        if (doc.isRevoked) {
            return res.status(409).json({ success: false, message: 'Tài liệu đã bị thu hồi, không thể ký' });
        }
        if (!(doc.requiredThreshold > 0)) {
            return res.status(400).json({ success: false, message: 'Tài liệu không yêu cầu chữ ký đa bên' });
        }
        const isRequired = doc.requiredSigners.some(a => String(a).toLowerCase() === signerLc);
        if (!isRequired) {
            return res.status(403).json({ success: false, message: 'Địa chỉ ví không nằm trong danh sách người ký của tài liệu' });
        }
        const dup = await PendingSignature.findOne({ docId, signerAddress: signerLc }).select('_id').lean();
        if (dup) {
            return res.status(409).json({ success: false, message: 'Ví này đã nộp chữ ký cho tài liệu rồi' });
        }

        // Verify EIP-712: domain + message PHẢI khớp recipe contract
        // (sealVerify.js dùng chung với test/contract.test.js signSeal).
        // chainId lấy từ provider — cùng nguồn với getChainContract.
        const chainId = (await provider.getNetwork()).chainId;
        const domain = sealDomain(chainId, CONTRACT_ADDRESS);
        const message = sealMessage(docId, doc.fileHash, doc.ipfsURI, doc.expiresAt, doc.previousDocId);
        let recovered;
        try {
            recovered = recoverSealSigner(domain, message, signature);
        } catch (e) {
            return res.status(400).json({ success: false, message: 'Chữ ký không hợp lệ (không recover được)' });
        }
        // Chữ ký phải recover ra ĐÚNG ví đang đăng nhập — chữ ký của doc khác /
        // metadata khác sẽ recover ra địa chỉ khác → từ chối (contract cũng revert).
        if (String(recovered).toLowerCase() !== signerLc) {
            return res.status(400).json({ success: false, message: 'Chữ ký không khớp với nội dung tài liệu hoặc ví người ký' });
        }

        try {
            // Snapshot metadata on-chain lúc ký — signatureAnalysis dùng để
            // detect doc bị thay đổi sau khi người ta đã ký.
            await PendingSignature.create({
                docId, signerAddress: signerLc, signature,
                fileHash: doc.fileHash, ipfsURI: doc.ipfsURI,
                expiresAt: Number(doc.expiresAt || 0), previousDocId: doc.previousDocId || ''
            });
        } catch (e) {
            if (e && e.code === 11000) {
                return res.status(409).json({ success: false, message: 'Ví này đã nộp chữ ký cho tài liệu rồi' });
            }
            throw e;
        }

        const sigs = await PendingSignature.find({ docId }).select('signerAddress').lean();
        const count = sigs.length;
        const reached = count >= doc.requiredThreshold;
        res.json({
            success: true,
            docId,
            count,
            threshold: doc.requiredThreshold,
            requiredSigners: doc.requiredSigners,
            reachedThreshold: reached,
            message: reached
                ? 'Đã đủ chữ ký — có thể nộp sealDocument lên chuỗi'
                : `Đã lưu chữ ký (${count}/${doc.requiredThreshold})`
        });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Lỗi lưu chữ ký', error: error.message });
    }
});

// Danh sách chữ ký đang chờ của 1 doc — phục vụ UI hiển thị "CHỜ KÝ x/y" và
// nút "Nộp chữ ký lên chain". Chữ ký + địa chỉ signer không phải dữ liệu bí mật
// (sẽ public trên chain sau khi seal) nhưng vẫn yêu cầu đăng nhập.
// Chain lỗi → vẫn trả phần Mongo, kèm cờ chainOk=false để UI degrade nhẹ.
app.get('/api/documents/:docId/signatures', sigLimiter, requireAuth, async (req, res) => {
    try {
        const docId = String(req.params.docId || '');
        if (!DOC_ID_RE.test(docId)) {
            return res.status(400).json({ success: false, message: 'docId không hợp lệ' });
        }
        const rows = await PendingSignature.find({ docId }).sort({ createdAt: 1 }).lean();
        let threshold = null, sealed = null, chainOk = false;
        try {
            const doc = await getSealDocOnChain(docId);
            threshold = doc.requiredThreshold;
            sealed = doc.isSealed;
            chainOk = true;
        } catch (e) {}
        res.json({
            success: true,
            docId,
            chainOk,
            sealed,
            threshold,
            count: rows.length,
            signers: rows.map(r => r.signerAddress),
            signatures: rows.map(r => ({ signerAddress: r.signerAddress, signature: r.signature, createdAt: r.createdAt }))
        });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Lỗi truy vấn chữ ký' });
    }
});

// =====================================================================
// PHÂN TÍCH CHỮ KÝ SỐ XUYÊN TÀI LIỆU — QUẢN LÝ/ADMIN only.
// Đối chiếu PendingSignature (Mongo) với doc on-chain: chữ ký giả,
// người ký ngoài requiredSigners, tự ký, metadata cũ, tái sử dụng
// chữ ký cho nội dung trùng, doc mất trên chain. Logic phân tích nằm
// trong signatureAnalysis.js (pure, unit-tested); route này chỉ nạp
// dữ liệu: sigs từ Mongo + doc on-chain (1 lần/docId, cache trong Map).
// Giới hạn: chỉ cover chữ ký PENDING — chữ ký đã seal không truy vết
// được địa chỉ từng người từ event on-chain.
// =====================================================================
app.get('/api/signatures/analysis', sigLimiter, requireAuth, requireRole('QUẢN LÝ'), async (req, res) => {
    try {
        const sigs = await PendingSignature.find().sort({ createdAt: 1 }).lean();
        const docIds = [...new Set(sigs.map(s => s.docId))];
        const docs = new Map();
        // Đọc on-chain song song nhưng giới hạn burst — mỗi getDocument 1 RPC
        for (let i = 0; i < docIds.length; i += 10) {
            await Promise.all(docIds.slice(i, i + 10).map(async (id) => {
                try { docs.set(id, await getSealDocOnChain(id)); }
                catch (e) { docs.set(id, null); }
            }));
        }
        const chainId = (await provider.getNetwork()).chainId;
        const result = analyzeSignatures(sigs, docs, {
            chainId,
            verifyingContract: CONTRACT_ADDRESS
        });
        res.json({ success: true, ...result });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Lỗi phân tích chữ ký' });
    }
});

// Trạng thái seal RÚT GỌN cho trang verify công khai — KHÔNG cần đăng nhập.
// Chỉ trả count, không trả chữ ký/địa chỉ signer. pendingCount đọc từ
// PendingSignature (off-chain — chữ ký chưa lên chain); threshold/sealed
// đọc on-chain. hasSigned on-chain luôn false trước seal nên KHÔNG dùng.
app.get('/api/documents/:docId/seal-status', sigLimiter, async (req, res) => {
    try {
        const docId = String(req.params.docId || '');
        if (!DOC_ID_RE.test(docId)) {
            return res.status(400).json({ success: false, message: 'docId không hợp lệ' });
        }
        const pendingCount = await PendingSignature.countDocuments({ docId });
        let threshold = null, sealed = null, chainOk = false;
        try {
            const doc = await getSealDocOnChain(docId);
            threshold = doc.requiredThreshold;
            sealed = doc.isSealed;
            chainOk = true;
        } catch (e) {}
        res.json({ success: true, docId, pendingCount, threshold, sealed, chainOk });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Lỗi truy vấn trạng thái seal' });
    }
});

// Truy vết dòng đời phiên bản — public: chuỗi v1 → v2 → v3 của một tài liệu,
// ai được thay thế bởi ai. Liên kết replacesDocId lưu ở MongoDB (truy vấn);
// khi bản cũ bị thu hồi, con trỏ ngược "Thay thế bởi <docId>" nằm bất biến
// trong revocationReason on-chain.
app.get('/api/documents/:docId/lineage', async (req, res) => {
    try {
        const docId = req.params.docId;
        if (!/^[\w.\-]{1,300}$/.test(docId)) {
            return res.status(400).json({ success: false, message: 'docId không hợp lệ' });
        }
        const batches = await Batch.find({}).select('uploader timestamp files').lean();
        const all = [];
        for (const b of batches) for (const f of b.files) {
            all.push({ ...f, timestamp: f.timestamp || b.timestamp });
        }
        const r = buildVersionChain(all, docId);
        if (!r) return res.status(404).json({ success: false, message: 'Không tìm thấy tài liệu' });
        res.json({ success: true, ...r });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Lỗi truy vết phiên bản' });
    }
});

// =====================================================================
// AUDIT ĐỐI SOÁT on-chain ↔ MongoDB (ADMIN) — phát hiện DB bị sửa/xóa
// =====================================================================
const AUDIT_CHECK_CAP = 300;  // giới hạn getDocument calls mỗi lần reconcile
const AUDIT_REINDEX_CAP = 100;

// Quét event DocumentAddedV2 — chunk lớn, dừng êm khi RPC lỗi (trả complete=false)
// args v2: [0]docId [1]fileHash [2]ipfsURI [3]prevDocId [4]expiresAt
//          [5]requiredSigners [6]requiredThreshold [7]uploader
async function scanChainAddedEvents() {
    const contract = getChainContract();
    const latest = await provider.getBlockNumber();
    const START = 11740000, CHUNK = 45000;
    const events = [];
    let complete = true;
    for (let from = START; from <= latest; from += CHUNK) {
        const to = Math.min(from + CHUNK - 1, latest);
        try {
            const chunk = await contract.queryFilter(contract.filters.DocumentAddedV2(), from, to);
            for (const ev of chunk) {
                events.push({
                    docId: ev.args[0], fileHash: String(ev.args[1] || '').toLowerCase(),
                    ipfsURI: String(ev.args[2] || ''), uploader: String(ev.args[7] || '').toLowerCase(),
                    txHash: ev.transactionHash
                });
            }
        } catch (e) {
            complete = false;
            console.warn('[AUDIT] Dừng quét event tại block', from, '-', to, e.message);
            break;
        }
    }
    return { events, complete, latest };
}

app.get('/api/audit/reconcile', requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
        // 1. Gom toàn bộ bản ghi Mongo (batch files + partner docs)
        const mongoDocs = new Map(); // docId -> {fileHash, isRevoked, source}
        const batches = await Batch.find({}).select('uploader files').lean();
        for (const b of batches) for (const f of (b.files || [])) {
            if (f.docId) mongoDocs.set(f.docId, { fileHash: (f.fileHash || '').toLowerCase(), isRevoked: !!f.isRevoked, source: 'batch' });
        }
        const partners = await PartnerDocument.find({}).select('docId fileHash isRevoked').lean();
        for (const p of partners) {
            mongoDocs.set(p.docId, { fileHash: (p.fileHash || '').toLowerCase(), isRevoked: !!p.isRevoked, source: 'partner' });
        }

        // 2. Đối chiếu Mongo → chain (cap RPC calls)
        const contract = getChainContract();
        const mismatches = [], missingOnChain = [], checkErrors = [];
        const ids = [...mongoDocs.keys()];
        for (const docId of ids.slice(0, AUDIT_CHECK_CAP)) {
            const m = mongoDocs.get(docId);
            try {
                const d = await contract.getDocument(docId);
                const chainHash = String(d[0] || '').toLowerCase();
                const chainRevoked = !!d[4];
                if (!chainHash) { missingOnChain.push(docId); continue; }
                if (chainHash !== m.fileHash) mismatches.push({ docId, field: 'fileHash', mongo: m.fileHash, chain: chainHash });
                if (chainRevoked !== m.isRevoked) mismatches.push({ docId, field: 'isRevoked', mongo: m.isRevoked, chain: chainRevoked });
            } catch (e) { checkErrors.push(docId); }
        }

        // 3. Quét event → doc trên chain mà Mongo không có (orphan)
        let orphansOnChain = [], chainScan = { complete: false };
        try {
            const scan = await scanChainAddedEvents();
            chainScan = { complete: scan.complete, latest: scan.latest };
            orphansOnChain = scan.events.filter(e => !mongoDocs.has(e.docId))
                .map(e => ({ docId: e.docId, fileHash: e.fileHash, uploader: e.uploader, txHash: e.txHash }));
        } catch (e) {
            console.warn('[AUDIT] chain scan lỗi:', e.message);
        }

        res.json({
            success: true,
            stats: {
                mongoDocs: mongoDocs.size, checked: Math.min(ids.length, AUDIT_CHECK_CAP),
                unchecked: Math.max(0, ids.length - AUDIT_CHECK_CAP),
                mismatches: mismatches.length, missingOnChain: missingOnChain.length,
                checkErrors: checkErrors.length, orphansOnChain: orphansOnChain.length,
                chainScanComplete: chainScan.complete
            },
            mismatches: mismatches.slice(0, 200),
            missingOnChain: missingOnChain.slice(0, 200),
            checkErrors: checkErrors.slice(0, 50),
            orphansOnChain: orphansOnChain.slice(0, 200),
            chainScan
        });
    } catch (e) {
        res.status(500).json({ success: false, message: 'Lỗi đối soát: ' + e.message });
    }
});

// Re-index: khôi phục bản ghi Mongo tối thiểu cho doc có trên chain nhưng
// thiếu trong DB (bị xóa/sửa). Chỉ metadata — fileName suy ra từ docId,
// visibility private (an toàn: không lộ nội dung file người khác).
app.post('/api/audit/reindex', requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
        const docIds = (Array.isArray(req.body && req.body.docIds) ? req.body.docIds : [])
            .filter(id => typeof id === 'string' && /^[\w.\-]{1,300}$/.test(id))
            .slice(0, AUDIT_REINDEX_CAP);
        if (!docIds.length) return res.status(400).json({ success: false, message: 'Thiếu docIds hợp lệ' });

        // Bỏ qua docId đã có trong Mongo — tránh nhân bản
        const existBatch = await Batch.find({ 'files.docId': { $in: docIds } }).select('files.docId').lean();
        const existPartner = await PartnerDocument.find({ docId: { $in: docIds } }).select('docId').lean();
        const existing = new Set([...existBatch.flatMap(b => b.files.map(f => f.docId)), ...existPartner.map(p => p.docId)]);
        const todo = docIds.filter(id => !existing.has(id));

        const contract = getChainContract();
        const valid = new Map();
        for (const id of todo) {
            try {
                const d = await contract.getDocument(id);
                if (d[0]) valid.set(id, {
                    fileHash: String(d[0]).toLowerCase(), ipfsURI: String(d[1] || ''),
                    uploader: String(d[3] || '').toLowerCase()
                });
            } catch (e) {}
        }
        if (!valid.size) return res.json({ success: true, reindexed: 0, message: 'Không docId nào tồn tại trên chain' });

        const files = [...valid.entries()].map(([docId, d]) => ({
            docId, fileName: docId.replace(/_\d+$/, '').replace(/\.enc$/, ''),
            fileHash: d.fileHash, ipfsCID: d.ipfsURI.replace('ipfs://', ''),
            visibility: 'private', reindexed: true
        }));
        const batchId = `reindex_${Date.now()}`;
        const uploader = req.user.address;
        await Batch.findOneAndUpdate({ batchId }, {
            $set: { batchId, merkleRoot: 'reindexed', ipfsCID: 'reindexed', txHash: 'reindexed', uploader, files, timestamp: Date.now() }
        }, { upsert: true });
        res.json({ success: true, reindexed: files.length, skipped: todo.length - files.length, batchId });
    } catch (e) {
        res.status(500).json({ success: false, message: 'Lỗi re-index: ' + e.message });
    }
});

// Map docId -> orgName của tài liệu đối tác (upload qua /api/v1 bằng API key,
// server ký on-chain hộ bằng ví ADMIN). Sổ cái dùng map này để hiện badge
// "ĐỐI TÁC" thay vì hiểu nhầm là tài liệu do ADMIN tự upload.
app.get('/api/partner-docs', requireAuth, requireViewer, async (req, res) => {
    try {
        const docs = await PartnerDocument.find({}, 'docId orgName fileName').lean();
        const partners = {};
        for (const d of docs) partners[d.docId] = d.orgName || 'Tổ chức đối tác';
        res.json({ success: true, partners });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Lỗi lấy danh sách tài liệu đối tác' });
    }
});

// Trả khóa giải mã cho người được phép. public: mọi ví đăng nhập; private:
// CHỈ uploader — quyền riêng tư là cá nhân tuyệt đối, kể cả ADMIN cũng
// không mở được tài liệu private của ví khác.
app.get('/api/documents/:docId/key', requireAuth, requireViewer, async (req, res) => {
    try {
        const docId = req.params.docId;
        if (!/^[\w.\-]{1,300}$/.test(docId)) {
            return res.status(400).json({ success: false, message: 'docId không hợp lệ' });
        }
        const batch = await Batch.findOne({ "files.docId": docId }).lean();
        const file = batch && batch.files.find(f => f.docId === docId);
        // Tài liệu đối tác (PartnerDocument) không nằm trong Batch → 404:
        // không ví nào — kể cả ADMIN — được lấy khóa/mở nội dung trên sổ cái.
        // Chỉ tổ chức sở hữu API key tải về qua /api/v1/documents/:docId/download.
        if (!file) return res.status(404).json({ success: false, message: 'Không tìm thấy tài liệu' });

        const isUploader = String(batch.uploader || '').toLowerCase() === req.user.address;
        if (!isUploader && (file.visibility || 'private') !== 'public') {
            return res.status(403).json({ success: false, message: 'Tài liệu riêng tư — chỉ người tải lên được mở' });
        }
        if (!file.encKey) {
            // selfCustody: server cố tình không giữ khóa — client phải hỏi mật khẩu
            if (file.selfCustody) {
                return res.status(403).json({ success: false, code: 'SELF_CUSTODY', message: 'Tài liệu tự giữ khóa — server không lưu mật khẩu giải mã' });
            }
            return res.status(404).json({ success: false, message: 'Tài liệu không có khóa lưu trữ (upload trước khi có tính năng này)' });
        }
        const key = unwrapKey(file.encKey);
        if (key === null) return res.status(500).json({ success: false, message: 'Không giải được khóa lưu trữ' });
        res.json({ success: true, key });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Lỗi lấy khóa giải mã' });
    }
});

// Đổi chế độ hiển thị public ↔ private. Chỉ chủ sở hữu (uploader) — quyền
// riêng tư là cá nhân tuyệt đối nên ADMIN cũng không được lật chế độ file
// của ví khác. Tài liệu đã thu hồi (đã xuống danh sách Hủy Bỏ) không đổi.
app.post('/api/documents/:docId/visibility', requireAuth, async (req, res) => {
    try {
        const docId = req.params.docId;
        if (!/^[\w.\-]{1,300}$/.test(docId)) {
            return res.status(400).json({ success: false, message: 'docId không hợp lệ' });
        }
        const vis = req.body && req.body.visibility;
        if (!['public', 'private'].includes(vis)) {
            return res.status(400).json({ success: false, message: 'visibility phải là public hoặc private' });
        }
        const batch = await Batch.findOne({ "files.docId": docId });
        const file = batch && batch.files.find(f => f.docId === docId);
        if (!file) return res.status(404).json({ success: false, message: 'Không tìm thấy tài liệu' });
        if (String(batch.uploader || '').toLowerCase() !== req.user.address) {
            return res.status(403).json({ success: false, message: 'Chỉ người tải lên được đổi chế độ hiển thị' });
        }
        if (file.isRevoked) return res.status(409).json({ success: false, message: 'Tài liệu đã thu hồi — không đổi được chế độ' });
        if ((file.visibility || 'private') === vis) {
            return res.json({ success: true, visibility: vis, unchanged: true });
        }
        file.visibility = vis;
        await batch.save();
        res.json({ success: true, visibility: vis });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Lỗi đổi chế độ hiển thị' });
    }
});

app.post('/api/batches/revoke', requireAuth, requireRole('QUẢN LÝ'), async (req, res) => {
    try {
        const { docId, reason } = req.body || {};
        if (typeof docId !== 'string' || !docId.trim()) {
            return res.status(400).json({ success: false, message: 'Thiếu docId hợp lệ' });
        }
        const batch = await Batch.findOne({ "files.docId": docId });
        if (!batch) {
            // Tài liệu đối tác (PartnerDocument) — uploader on-chain là ví server
            // (ADMIN) nên contract chỉ cho ADMIN thu hồi; đồng bộ cờ vào MongoDB.
            const pdoc = await PartnerDocument.findOne({ docId });
            if (!pdoc) return res.status(404).json({ success: false, message: 'Không tìm thấy tài liệu' });
            if (pdoc.isRevoked) return res.status(409).json({ success: false, message: 'Tài liệu đã bị thu hồi trước đó' });
            const callerRank = await getRoleRank(req.user.address);
            if (callerRank < 3) {
                return res.status(403).json({ success: false, message: 'Chỉ ADMIN được thu hồi tài liệu đối tác' });
            }
            pdoc.isRevoked = true;
            pdoc.revocationReason = (typeof reason === 'string' && reason.trim()) || 'Thu hồi bởi ADMIN';
            pdoc.revokedBy = req.user.address;
            pdoc.revokedAt = new Date();
            await pdoc.save();
            // Thu hồi bản gốc → mọi bản ghi dùng chung (tham chiếu cùng docId
            // on-chain) cũng mất hiệu lực — đồng bộ cờ cho các đối tác tham chiếu
            await PartnerDocument.updateMany(
                { refDocId: docId },
                { $set: { isRevoked: true, revocationReason: pdoc.revocationReason, revokedBy: pdoc.revokedBy, revokedAt: pdoc.revokedAt } }
            );
            return res.json({ success: true });
        }

        const file = batch.files.find(f => f.docId === docId);
        if (!file) return res.status(404).json({ success: false, message: 'Không tìm thấy tài liệu trong lô' });
        if (file.isRevoked) return res.status(409).json({ success: false, message: 'Tài liệu đã bị thu hồi trước đó' });

        // Tài liệu của ví ADMIN chỉ ADMIN được thu hồi — chặn lớp 2 (lớp 1 nằm trên contract)
        const uploaderRank = await getRoleRank(batch.uploader);
        const callerRank = await getRoleRank(req.user.address);
        if (uploaderRank === 3 && callerRank < 3) {
            return res.status(403).json({ success: false, message: 'Quản lý không được thu hồi tài liệu của Admin' });
        }

        // Dòng đời phiên bản: doc đã có bản kế nhiệm mà reason trống → tự điền
        // "Thay thế bởi <docId_mới>" — con trỏ v1→v2 này nằm bất biến trong
        // revocationReason khi giao dịch thu hồi ghi on-chain.
        let effectiveReason = (typeof reason === 'string' && reason.trim()) || '';
        if (!effectiveReason) {
            const succ = await Batch.findOne({ 'files.replacesDocId': docId }).select('files.$').lean();
            const sf = succ && succ.files && succ.files[0];
            if (sf) effectiveReason = `Thay thế bởi ${sf.docId}`;
        }

        file.isRevoked = true;
        file.revocationReason = effectiveReason;
        file.revokedBy = req.user.address; // lấy từ JWT — chống giả mạo người ra lệnh
        file.revokedAt = Date.now();
        await batch.save();

        // Thông báo cho ví chủ sở hữu khi NGƯỜI KHÁC (quản lý/admin) thu hồi tài liệu của họ
        const uploaderAddr = String(batch.uploader || '').toLowerCase();
        if (uploaderAddr && uploaderAddr !== req.user.address) {
            try {
                await Notification.create({
                    address: uploaderAddr, type: 'doc_revoked',
                    title: 'Tài liệu của bạn đã bị thu hồi',
                    message: `Tài liệu "${file.fileName || docId}" (ID: ${docId}) đã bị thu hồi bởi ${req.user.address}. Lý do: ${effectiveReason || 'Không ghi'}`,
                    meta: { docId, fileName: file.fileName, reason: effectiveReason, revokedBy: req.user.address }
                });
            } catch (e) { console.warn('[NOTIF] Lỗi tạo thông báo thu hồi:', e.message); }
        }

        // Hoàn trả dung lượng cho ví uploader — server tự tính, không tin client
        try {
            let sizeMB = 0.05;
            if (file.fileSize) {
                if (file.fileSize.includes('MB')) sizeMB = parseFloat(file.fileSize);
                else if (file.fileSize.includes('KB')) sizeMB = parseFloat(file.fileSize) / 1024;
                if (!isFinite(sizeMB) || sizeMB <= 0) sizeMB = 0.05;
            }
            const upAddr = String(batch.uploader || '').toLowerCase();
            const uw = await Wallet.findOne({ address: upAddr });
            if (uw) {
                uw.storageUsed = Math.max(0, Number(((uw.storageUsed || 0) - sizeMB).toFixed(2)));
                await uw.save();
            }
        } catch (e) {
            console.warn('[REVOKE] Không trừ được dung lượng ví uploader:', e.message);
        }

        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, message: "Lỗi thu hồi tài liệu" });
    }
});

// =====================================================================
// THÔNG BÁO & PHIÊN ĐĂNG NHẬP THEO THIẾT BỊ
// =====================================================================
app.get('/api/notifications', requireAuth, async (req, res) => {
    try {
        const list = await Notification.find({ address: req.user.address })
            .sort({ createdAt: -1 }).limit(50).lean();
        const unread = list.filter(n => !n.read).length;
        res.json({ success: true, notifications: list, unread });
    } catch (e) {
        res.status(500).json({ success: false, message: 'Lỗi lấy thông báo' });
    }
});

app.post('/api/notifications/read', requireAuth, async (req, res) => {
    try {
        await Notification.updateMany({ address: req.user.address, read: false }, { $set: { read: true } });
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ success: false, message: 'Lỗi đánh dấu đã đọc' });
    }
});

// Gửi thông báo hàng loạt tới các ví — Quản lý trở lên (tab phân quyền ví)
app.post('/api/notifications/send', requireAuth, requireRole('QUẢN LÝ'), async (req, res) => {
    try {
        const { addresses, message } = req.body || {};
        const msg = String(message || '').trim();
        if (!Array.isArray(addresses) || !addresses.length) {
            return res.status(400).json({ success: false, message: 'Chưa chọn ví nào' });
        }
        if (addresses.length > 200) {
            return res.status(400).json({ success: false, message: 'Tối đa 200 ví mỗi lần gửi' });
        }
        if (!msg || msg.length > 1000) {
            return res.status(400).json({ success: false, message: 'Nội dung thông báo bắt buộc (tối đa 1000 ký tự)' });
        }
        const valid = [...new Set(addresses.map(a => String(a).toLowerCase()).filter(a => /^0x[a-f0-9]{40}$/.test(a)))];
        if (!valid.length) {
            return res.status(400).json({ success: false, message: 'Không có địa chỉ ví hợp lệ' });
        }
        const docs = valid.map(address => ({
            address, type: 'system',
            title: 'Thông báo từ quản trị viên',
            message: msg,
            meta: { from: req.user.address }
        }));
        await Notification.insertMany(docs);
        res.json({ success: true, sent: docs.length });
    } catch (e) {
        res.status(500).json({ success: false, message: 'Lỗi gửi thông báo' });
    }
});

// Danh sách thiết bị đang giữ phiên đăng nhập của ví này (gồm cả pending chờ duyệt)
app.get('/api/sessions', requireAuth, async (req, res) => {
    try {
        // Chỉ trả phiên "còn sống": lastSeen trong 24h (= JWT TTL). Phiên cũ
        // hơn 24h thực tế đã chết — không đếm, tránh số liệu phình mãi.
        // Phiên pending cũng phải fresh: thiết bị bỏ chờ quá 24h (không
        // lastSeen lại) tự ẩn khỏi badge/danh sách duyệt — nếu nó đăng nhập
        // lại, lastSeen được gia hạn và phiên pending hiện trở lại.
        const FRESH_MS = 24 * 60 * 60 * 1000;
        const sessions = await DeviceSession.find({
            address: req.user.address,
            revoked: { $ne: true }, status: { $ne: 'revoked' },
            lastSeen: { $gte: Date.now() - FRESH_MS }
        }).sort({ lastSeen: -1 }).lean();
        res.json({
            success: true,
            sessions: sessions.map(s => ({
                deviceId: s.deviceId, deviceLabel: s.deviceLabel,
                ip: s.ip || '', userAgent: s.userAgent || '',
                createdAt: s.createdAt, lastSeen: s.lastSeen,
                status: s.revoked === true ? 'revoked' : (s.status || 'active'),
                current: s.deviceId === req.user.dev
            }))
        });
    } catch (e) {
        res.status(500).json({ success: false, message: 'Lỗi lấy danh sách phiên' });
    }
});

// Phê duyệt một thiết bị đang pending — chỉ từ thiết bị đang active của cùng ví.
// requireStepUp: bắt ký MetaMask lại — kẻ mượn session sống không duyệt được máy mình.
app.post('/api/sessions/approve', requireAuth, requireStepUp, async (req, res) => {
    try {
        const { deviceId } = req.body || {};
        if (typeof deviceId !== 'string' || !/^[a-z0-9_-]{8,64}$/i.test(deviceId)) {
            return res.status(400).json({ success: false, message: 'Thiếu deviceId hợp lệ' });
        }
        const r = await DeviceSession.findOneAndUpdate(
            { address: req.user.address, deviceId, status: 'pending' },
            { $set: { status: 'active', revoked: false, lastSeen: Date.now() } },
            { returnDocument: 'after' }
        );
        if (!r) return res.status(404).json({ success: false, message: 'Không tìm thấy phiên chờ duyệt' });
        try {
            await Notification.create({
                address: req.user.address, type: 'device_approved',
                title: 'Thiết bị đã được phê duyệt',
                message: `Thiết bị "${r.deviceLabel || deviceId}" đã được bạn phê duyệt đăng nhập.`,
                meta: { deviceId }
            });
        } catch (e) {}
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ success: false, message: 'Lỗi phê duyệt thiết bị' });
    }
});

// Kick/từ chối một thiết bị — JWT của thiết bị đó sẽ bị requireAuth từ chối từ request kế tiếp.
// requireStepUp: kẻ chiếm session không thể kick máy chủ ví để chiếm quyền.
app.post('/api/sessions/revoke', requireAuth, requireStepUp, async (req, res) => {
    try {
        const { deviceId } = req.body || {};
        if (typeof deviceId !== 'string' || !/^[a-z0-9_-]{8,64}$/i.test(deviceId)) {
            return res.status(400).json({ success: false, message: 'Thiếu deviceId hợp lệ' });
        }
        const r = await DeviceSession.findOneAndUpdate(
            { address: req.user.address, deviceId },
            { $set: { status: 'revoked', revoked: true } }
        );
        if (!r) return res.status(404).json({ success: false, message: 'Không tìm thấy phiên' });

        if (deviceId !== req.user.dev) {
            try {
                await Notification.create({
                    address: req.user.address, type: 'session_revoked',
                    title: 'Đã thu hồi một phiên đăng nhập',
                    message: `Phiên trên thiết bị "${r.deviceLabel || deviceId}" đã bị bạn thu hồi.`,
                    meta: { deviceId }
                });
            } catch (e) {}
        }
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ success: false, message: 'Lỗi thu hồi phiên' });
    }
});

// =====================================================================
// PARTNER API (B2B) — đối tác (trường/bệnh viện) gọi server-to-server
// bằng header x-api-key, không cần MetaMask/JWT.
// Server tự mã hóa AES, pin IPFS và ký giao dịch on-chain bằng PRIVATE_KEY.
// =====================================================================

// Contract có quyền ghi — ký bằng ví deploy (PRIVATE_KEY). Lazy init.
let chainWriter = null;
function getChainWriter() {
    if (!chainWriter) {
        if (!process.env.PRIVATE_KEY) throw new Error('Server chưa cấu hình PRIVATE_KEY — không ký được giao dịch');
        const signer = new ethers.Wallet(process.env.PRIVATE_KEY, provider);
        // Contract v2: addDocumentsV2(ids, hashes, uris, prevIds, expiresAts).
        // Partner API chưa hỗ trợ versioning/hạn/multi-sig → prevIds rỗng, expiresAts=0.
        chainWriter = new ethers.Contract(CONTRACT_ADDRESS, [
            "function addDocumentsV2(string[] _documentIds, string[] _fileHashes, string[] _ipfsURIs, string[] _previousDocIds, uint256[] _expiresAts)",
            "function revokeDocument(string _documentId, string _reason)"
        ], signer);
    }
    return chainWriter;
}

// Rate limit mềm theo key: 60 req/phút — in-memory, đủ cho demo/tích hợp nhẹ
const apiKeyHits = new Map(); // keyId -> { count, resetAt }
async function requireApiKey(req, res, next) {
    try {
        const token = req.get('x-api-key') || '';
        if (!/^sk_live_[a-zA-Z0-9]{16,64}$/.test(token)) {
            return res.status(401).json({ success: false, message: 'Thiếu hoặc sai định dạng header x-api-key' });
        }
        const keyHash = crypto.createHash('sha256').update(token).digest('hex');
        const key = await ApiKey.findOne({ keyHash, revoked: false }).lean();
        if (!key) return res.status(401).json({ success: false, message: 'API key không hợp lệ hoặc đã bị thu hồi' });

        const now = Date.now();
        let bucket = apiKeyHits.get(String(key._id));
        if (!bucket || now > bucket.resetAt) {
            bucket = { count: 0, resetAt: now + 60000 };
            apiKeyHits.set(String(key._id), bucket);
        }
        if (++bucket.count > 60) {
            return res.status(429).json({ success: false, message: 'Quá giới hạn 60 request/phút cho API key này' });
        }

        req.apiKey = key;
        ApiKey.updateOne({ _id: key._id }, { $set: { lastUsedAt: new Date() } }).catch(() => {});
        next();
    } catch (e) {
        res.status(500).json({ success: false, message: 'Lỗi xác thực API key' });
    }
}

// Upload tài liệu: file plaintext → server mã hóa AES → IPFS → ghi on-chain → lưu DB
app.post('/api/v1/documents', requireApiKey, uploadSingle('document'), async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ success: false, message: 'Thiếu file (field "document")' });

        // Self-custody: đối tác tự cung cấp encryptionKey → server mã hóa bằng
        // key đó nhưng KHÔNG escrow (không lưu encKey). Độ dài 8-256 ký tự.
        const selfKey = typeof req.body.encryptionKey === 'string' && req.body.encryptionKey.trim()
            ? req.body.encryptionKey.trim() : null;
        if (selfKey && (selfKey.length < 8 || selfKey.length > 256)) {
            return res.status(400).json({ success: false, message: 'encryptionKey phải dài 8-256 ký tự' });
        }

        const fileHash = crypto.createHash('sha256').update(req.file.buffer).digest('hex');
        const chunkHashes = computeChunkHashesBuffer(req.file.buffer);
        const safeFileName = (req.file.originalname.replace(/[^a-zA-Z0-9.\-_]/g, '') || 'file').substring(0, 100);
        const documentId = `${safeFileName}_${Date.now()}`;

        // Sổ trùng on-chain của ví server: mọi đối tác dùng chung msg.sender nên
        // nội dung đã được đóng dấu (bởi bất kỳ tổ chức nào) sẽ khiến contract
        // revert. Blockchain chỉ cần 1 bằng chứng cho 1 nội dung → thay vì ký
        // lại, cấp bản ghi THAM CHIẾU DÙNG CHUNG vào danh sách của đối tác này.
        if (process.env.PRIVATE_KEY) {
            try {
                const serverAddr = new ethers.Wallet(process.env.PRIVATE_KEY).address;
                const dupDocId = await getChainContract().getDocIdByHash(serverAddr, fileHash);
                if (dupDocId) {
                    const od = await getChainContract().getDocument(dupDocId);
                    if (!od.isRevoked) {
                        // Self-custody không áp dụng cho bản ghi dùng chung: ciphertext
                        // gốc đã mã hóa bằng khóa khác — key mới của đối tác không giải
                        // được. Từ chối rõ ràng thay vì âm thầm hạ xuống escrow.
                        if (selfKey) {
                            return res.status(409).json({ success: false, code: 'DUP_SHARED_REF',
                                message: 'Nội dung này đã được đóng dấu trên hệ thống — self-custody không áp dụng cho bản ghi dùng chung. Tải về qua escrow như thường, hoặc thay đổi nội dung file.' });
                        }
                        // Lấy CID + khóa bọc từ bản ghi gốc (file trùng byte →
                        // giải mã được bằng khóa gốc; không tốn IPFS, không tốn gas)
                        const srcPartner = await PartnerDocument.findOne({ docId: dupDocId }).lean();
                        const srcBatch = srcPartner ? null : await Batch.findOne({ 'files.docId': dupDocId }).select('files.$').lean();
                        const src = srcPartner || (srcBatch && srcBatch.files && srcBatch.files[0]) || null;
                        await PartnerDocument.create({
                            docId: documentId, apiKeyId: req.apiKey._id, orgName: req.apiKey.name,
                            fileName: req.file.originalname, fileHash,
                            chunkHashes: (src && src.chunkHashes) || chunkHashes,
                            fileSize: req.file.size,
                            ipfsCID: od.ipfsURI ? od.ipfsURI.replace('ipfs://', '') : (src && src.ipfsCID) || '',
                            encKey: (src && src.encKey) || '', txHash: '',
                            refDocId: dupDocId, isSharedRef: true
                        });
                        return res.json({
                            success: true, shared: true, documentId, refDocId: dupDocId, fileHash,
                            message: 'Nội dung này đã được đóng dấu trên hệ thống — tài liệu của bạn được gắn vào bản ghi dùng chung (cùng bằng chứng on-chain, không cần đóng dấu lại).'
                        });
                    }
                }
            } catch (dupErr) {
                console.warn('[PARTNER] Tra sổ trùng thất bại — để contract quyết định:', dupErr.message);
            }
        }

        // Mã hóa AES giống luồng web: CryptoJS.AES.encrypt(base64(bytes), passphrase)
        // self-custody: dùng encryptionKey đối tác cung cấp, KHÔNG lưu esckey
        const secretKey = selfKey || crypto.randomBytes(24).toString('hex');
        const encryptedText = CryptoJS.AES.encrypt(req.file.buffer.toString('base64'), secretKey).toString();

        // File đối tác cũng nằm trên cùng tài khoản Pinata → trừ vào quota chung 1GB
        if (!await checkIpfsQuota(res, Buffer.byteLength(encryptedText, 'utf8'))) return;

        let ipfsCID = "";
        try {
            const formData = new FormData();
            formData.append('file', Buffer.from(encryptedText, 'utf8'), { filename: safeFileName + '.enc' });
            const pinataResponse = await axios.post("https://api.pinata.cloud/pinning/pinFileToIPFS", formData, {
                maxBodyLength: "Infinity",
                headers: {
                    'Content-Type': `multipart/form-data; boundary=${formData._boundary}`,
                    'pinata_api_key': process.env.PINATA_API_KEY,
                    'pinata_secret_api_key': process.env.PINATA_API_SECRET,
                }
            });
            ipfsCID = pinataResponse.data.IpfsHash;
        } catch (ipfsErr) {
            const detail = ipfsErr.response?.data?.error?.reason || ipfsErr.response?.data?.error?.details || ipfsErr.message;
            return res.status(500).json({ success: false, message: `Lỗi tải lên IPFS: ${detail}` });
        }

        let txHash = '';
        try {
            const tx = await getChainWriter().addDocumentsV2(
                [documentId], [fileHash], [`ipfs://${ipfsCID}`], [''], [0]
            );
            const receipt = await tx.wait();
            txHash = receipt.hash;
        } catch (chainErr) {
            console.error('[PARTNER] Ghi on-chain lỗi:', chainErr.message);
            return res.status(502).json({ success: false, message: `File đã lên IPFS nhưng ghi blockchain thất bại: ${chainErr.message}` });
        }

        await PartnerDocument.create({
            docId: documentId, apiKeyId: req.apiKey._id, orgName: req.apiKey.name,
            fileName: req.file.originalname, fileHash, chunkHashes, fileSize: req.file.size,
            ipfsCID, encKey: selfKey ? undefined : wrapKey(secretKey), txHash,
            selfCustody: !!selfKey
        });

        res.json({ success: true, documentId, fileHash, ipfsCID, txHash, selfCustody: !!selfKey });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Lỗi upload đối tác', error: error.message });
    }
});

// Verify: gửi file + documentId → so hash với bản ghi on-chain (giống /api/verify, gọn hơn)
app.post('/api/v1/verify', requireApiKey, uploadSingle('document'), async (req, res) => {
    try {
        if (!req.file || !req.body.documentId) return res.status(400).json({ success: false, message: 'Thiếu file hoặc documentId' });
        let documentId = req.body.documentId;
        // Bản ghi dùng chung: docId của đối tác này trỏ sang docId on-chain gốc
        try {
            const pd = await PartnerDocument.findOne({ docId: documentId, apiKeyId: req.apiKey._id }).select('refDocId').lean();
            if (pd && pd.refDocId) documentId = pd.refDocId;
        } catch (_) {}
        if (typeof documentId !== 'string' || !/^[\w.\-]{1,300}$/.test(documentId)) {
            return res.status(400).json({ success: false, message: 'documentId không hợp lệ' });
        }
        const currentFileHash = crypto.createHash('sha256').update(req.file.buffer).digest('hex');
        let doc;
        try {
            doc = await getChainContract().getDocument(documentId);
        } catch (chainErr) {
            return res.status(404).json({ success: false, message: 'documentId không tồn tại trên blockchain' });
        }
        // getDocument v2: 11 fields — 6 đầu giữ nguyên thứ tự cũ
        const [originalHash, ipfsURI, timestamp, uploader, isRevoked, revocationReason,
               previousDocId, expiresAt, requiredSigners, requiredThreshold, isSealed] = doc;
        if (!originalHash) {
            return res.status(404).json({ success: false, message: 'documentId không tồn tại trên blockchain' });
        }
        res.json({
            success: true,
            match: currentFileHash === originalHash,
            documentId, isRevoked,
            timestamp: Number(timestamp) * 1000
        });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Lỗi xác thực', error: error.message });
    }
});

// Liệt kê chỉ tài liệu do chính API key này upload — không trả encKey
app.get('/api/v1/documents', requireApiKey, async (req, res) => {
    try {
        const docs = await PartnerDocument.find({ apiKeyId: req.apiKey._id })
            .select('docId fileName fileHash fileSize ipfsCID txHash isRevoked refDocId isSharedRef selfCustody createdAt')
            .sort({ createdAt: -1 }).lean();
        res.json({ success: true, documents: docs });
    } catch (e) {
        res.status(500).json({ success: false, message: 'Lỗi lấy danh sách tài liệu' });
    }
});

// Tải file gốc đã giải mã — chỉ cho tài liệu thuộc key này
app.get('/api/v1/documents/:docId/download', requireApiKey, async (req, res) => {
    try {
        const docId = req.params.docId;
        if (!/^[\w.\-]{1,300}$/.test(docId)) return res.status(400).json({ success: false, message: 'docId không hợp lệ' });
        const doc = await PartnerDocument.findOne({ docId, apiKeyId: req.apiKey._id });
        if (!doc) return res.status(404).json({ success: false, message: 'Không tìm thấy tài liệu của đối tác này' });

        // Self-custody: server không giữ khóa — bắt buộc ?key= do đối tác cung cấp
        let secretKey;
        if (doc.selfCustody) {
            const k = typeof req.query.key === 'string' ? req.query.key : '';
            if (!k) return res.status(400).json({ success: false, code: 'SELF_CUSTODY', message: 'Tài liệu self-custody — cần tham số ?key=<encryptionKey>' });
            if (k.length > 256) return res.status(400).json({ success: false, message: 'key không hợp lệ' });
            secretKey = k;
        } else {
            secretKey = doc.encKey ? unwrapKey(doc.encKey) : null;
            if (!secretKey) return res.status(500).json({ success: false, message: 'Không giải được khóa lưu trữ' });
        }

        const cid = doc.ipfsCID;
        let text = null;
        // Ưu tiên gateway Pinata riêng của tài khoản + gateway.pinata.cloud — ipfs.io hay bị 429
        for (const gw of [
            `https://azure-above-donkey-104.mypinata.cloud/ipfs/${cid}`,
            `https://gateway.pinata.cloud/ipfs/${cid}`,
            `https://ipfs.io/ipfs/${cid}`,
            `https://cloudflare-ipfs.com/ipfs/${cid}`
        ]) {
            try {
                const r = await axios.get(gw, { timeout: 20000, responseType: 'text' });
                if (r.data) { text = r.data; break; }
            } catch (e) {}
        }
        if (!text) return res.status(502).json({ success: false, message: 'Không tải được file từ IPFS gateway' });

        const decrypted = CryptoJS.AES.decrypt(text, secretKey).toString(CryptoJS.enc.Utf8); // base64 gốc
        const buf = Buffer.from(decrypted, 'base64');
        // Tự giữ khóa: sai key vẫn "giải mã" ra rác — bắt buộc đối chiếu hash gốc
        if (doc.fileHash && crypto.createHash('sha256').update(buf).digest('hex') !== doc.fileHash) {
            return res.status(403).json({ success: false, message: 'Sai encryptionKey — không giải mã được tài liệu' });
        }
        res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(doc.fileName || docId)}"`);
        res.setHeader('Content-Type', 'application/octet-stream');
        res.send(buf);
    } catch (e) {
        res.status(500).json({ success: false, message: 'Lỗi tải tài liệu' });
    }
});

// Thu hồi tài liệu đối tác — chỉ doc thuộc apiKeyId đang dùng (cách ly tổ chức,
// giống download). Server ký revokeDocument on-chain trước (chain là nguồn sự
// thật), thành công mới đồng bộ cờ vào PartnerDocument.
app.post('/api/v1/documents/:docId/revoke', requireApiKey, async (req, res) => {
    try {
        const docId = req.params.docId;
        if (!/^[\w.\-]{1,300}$/.test(docId)) {
            return res.status(400).json({ success: false, message: 'docId không hợp lệ' });
        }
        const reason = String(req.body?.reason || '').trim();
        if (!reason) return res.status(400).json({ success: false, message: 'Bắt buộc nhập lý do thu hồi' });
        if (reason.length > 500) return res.status(400).json({ success: false, message: 'Lý do quá dài (tối đa 500 ký tự)' });

        const doc = await PartnerDocument.findOne({ docId, apiKeyId: req.apiKey._id });
        if (!doc) return res.status(404).json({ success: false, message: 'Không tìm thấy tài liệu của đối tác này' });
        if (doc.isSharedRef || doc.refDocId) {
            return res.status(409).json({ success: false, message: 'Tài liệu dùng chung — chỉ tổ chức đóng dấu gốc hoặc ADMIN mới được thu hồi' });
        }
        if (doc.isRevoked) return res.status(409).json({ success: false, message: 'Tài liệu đã bị thu hồi trước đó' });

        let txHash = '';
        try {
            const tx = await getChainWriter().revokeDocument(docId, reason);
            const receipt = await tx.wait();
            txHash = receipt.hash;
        } catch (chainErr) {
            return res.status(502).json({ success: false, message: `Ghi thu hồi on-chain thất bại: ${chainErr.message}` });
        }

        doc.isRevoked = true;
        doc.revocationReason = reason;
        doc.revokedBy = `partner:${req.apiKey.name || req.apiKey.prefix || ''}`;
        doc.revokedAt = new Date();
        doc.revokeTxHash = txHash;
        await doc.save();
        res.json({ success: true, docId, txHash });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Lỗi thu hồi tài liệu' });
    }
});

// ---- Quản trị API keys (JWT + ADMIN) ----
app.post('/api/apikeys', requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
        const name = String(req.body?.name || '').trim();
        if (!name || name.length > 80) return res.status(400).json({ success: false, message: 'Tên đối tác không hợp lệ (1-80 ký tự)' });
        const token = 'sk_live_' + crypto.randomBytes(24).toString('hex');
        const keyHash = crypto.createHash('sha256').update(token).digest('hex');
        const doc = await ApiKey.create({ name, keyHash, prefix: token.slice(0, 14), createdBy: req.user.address });
        // token chỉ trả về ĐÚNG 1 LẦN — server không lưu plaintext
        res.status(201).json({ success: true, apiKey: { id: doc._id, name: doc.name, prefix: doc.prefix, createdAt: doc.createdAt }, token });
    } catch (e) {
        res.status(500).json({ success: false, message: 'Lỗi tạo API key' });
    }
});

app.get('/api/apikeys', requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
        const keys = await ApiKey.find().select('name prefix revoked lastUsedAt webhookUrl createdAt').sort({ createdAt: -1 }).lean();
        res.json({ success: true, keys });
    } catch (e) {
        res.status(500).json({ success: false, message: 'Lỗi lấy danh sách API key' });
    }
});

app.post('/api/apikeys/:id/revoke', requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
        const r = await ApiKey.findByIdAndUpdate(req.params.id, { $set: { revoked: true } });
        if (!r) return res.status(404).json({ success: false, message: 'Không tìm thấy API key' });
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ success: false, message: 'Lỗi thu hồi API key' });
    }
});

// Cấu hình webhook nhận cảnh báo tamper_attempt — rỗng = tắt. Chỉ http(s).
app.patch('/api/apikeys/:id/webhook', requireAuth, requireRole('ADMIN'), async (req, res) => {
    try {
        const url = String(req.body?.webhookUrl || '').trim();
        if (url && !/^https?:\/\//i.test(url)) {
            return res.status(400).json({ success: false, message: 'Webhook URL phải bắt đầu bằng http:// hoặc https://' });
        }
        if (url.length > 500) return res.status(400).json({ success: false, message: 'Webhook URL quá dài' });
        const r = await ApiKey.findByIdAndUpdate(req.params.id, { $set: { webhookUrl: url } });
        if (!r) return res.status(404).json({ success: false, message: 'Không tìm thấy API key' });
        res.json({ success: true, webhookUrl: url });
    } catch (e) {
        res.status(500).json({ success: false, message: 'Lỗi lưu webhook' });
    }
});

// =====================================================================
// PHỤC VỤ FRONTEND TĨNH — chỉ index.html + thư mục assets (KHÔNG serve
// thư mục gốc vì sẽ lộ .env, server.js, node_modules).
// Nhờ vậy backend + frontend cùng 1 cổng → expose ra ngoài chỉ cần 1 tunnel.
// =====================================================================
const __dirname = path.dirname(fileURLToPath(import.meta.url));
app.use('/assets', express.static(path.join(__dirname, 'assets')));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
// Xác thực công khai: khách không cần tài khoản — băm file tại trình duyệt rồi
// tra các API lookup/status/lineage vốn public (hash & docId đã public trên chain)
app.get('/verify', (req, res) => res.sendFile(path.join(__dirname, 'verify.html')));
// Cổng đối tác: giao diện đăng nhập bằng API key (sk_live_...) — upload/verify/
// list/download qua /api/v1 mà không cần ví MetaMask hay JWT
app.get('/partner', (req, res) => res.sendFile(path.join(__dirname, 'partner.html')));

app.listen(port, () => {
    console.log(`🚀 Server backend (API + xác thực) chạy tại cổng ${port}`);
});
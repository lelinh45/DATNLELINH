import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { ethers } from 'ethers';
import { createAuth } from '../auth.js';
import { createChatBot } from '../bot.js';

const JWT_SECRET = 'test-secret-bot';
const walletAdmin = ethers.Wallet.createRandom();
const walletManager = ethers.Wallet.createRandom();
const walletUser = ethers.Wallet.createRandom();
const walletOther = ethers.Wallet.createRandom();
const U = walletUser.address.toLowerCase();
const O = walletOther.address.toLowerCase();

// --- DB giả lập ---
const batches = [
    { batchId: 'b1', uploader: U, timestamp: Date.now() - 86400000, files: [
        { docId: 'doc-own-1', fileName: 'bao-cao-tai-chinh.pdf', uploader: U, visibility: 'private', isRevoked: false },
        { docId: 'doc-pub-1', fileName: 'bao-cao-cong-khai.pdf', uploader: O, visibility: 'public', isRevoked: false },
        { docId: 'doc-sec-1', fileName: 'bao-cao-bi-mat.pdf', uploader: O, visibility: 'private', isRevoked: false },
    ]},
];
const fakeBatchModel = {
    find: (q) => {
        const rx = q['files.fileName'].$regex;
        const re = new RegExp(rx, q['files.fileName'].$options || 'i');
        const hit = batches.filter(b => (b.files || []).some(f => re.test(f.fileName || '')));
        return { select: () => ({ limit: () => ({ lean: async () => hit.map(b => ({ ...b, files: b.files.map(f => ({ ...f })) })) }) }) };
    }
};
const staffDb = [
    { address: walletAdmin.address.toLowerCase(), role: 'ADMIN', status: 'ACTIVE' },
    { address: walletManager.address.toLowerCase(), role: 'QUẢN LÝ', status: 'ACTIVE' },
    { address: U, role: 'NHẬP LIỆU', status: 'ACTIVE' },
];
const fakeWalletModel = {
    findOne: async ({ address }) => staffDb.find(w => w.address === address) || null,
    find: (q) => {
        const roles = q.role.$in || [];
        return { select: () => ({ lean: async () => staffDb.filter(w => roles.includes(w.role) && w.status === 'ACTIVE').map(w => ({ address: w.address })) }) };
    }
};
const notifs = [];
const fakeNotificationModel = { create: async (d) => { notifs.push(d); return d; } };

// AI giả: trả text cố định; biến thể throw để test fallback
let aiShouldFail = false;
const fakeAi = { models: { generateContent: async () => {
    if (aiShouldFail) throw new Error('Gemini down');
    return { text: 'Đây là câu trả lời của AI' };
}}};

const walletDb = new Map(staffDb.map(w => [w.address, { role: w.role, status: w.status, roleGranted: true }]));
const authWalletModel = { findOne: async ({ address }) => walletDb.get(address) || null };

let server, baseUrl;
async function loginAs(wallet) {
    const chRes = await fetch(`${baseUrl}/api/auth/challenge?address=${wallet.address}`);
    const { challenge } = await chRes.json();
    const signature = await wallet.signMessage(challenge);
    const res = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address: wallet.address, signature, challenge })
    });
    return (await res.json()).token;
}
const hdr = (t) => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${t}` });
const post = (path, t, body) => fetch(`${baseUrl}${path}`, { method: 'POST', headers: hdr(t), body: JSON.stringify(body) });

before(async () => {
    const app = express();
    app.use(express.json());
    const auth = createAuth({ walletModel: authWalletModel, jwtSecret: JWT_SECRET });
    app.use('/api/auth', auth.router);
    const bot = createChatBot({
        batchModel: fakeBatchModel, walletModel: fakeWalletModel,
        notificationModel: fakeNotificationModel, requireAuth: auth.requireAuth,
        getRoleRank: auth.getRoleRank, ai: fakeAi
    });
    app.use('/api/chat', bot.router);
    server = app.listen(0);
    baseUrl = `http://127.0.0.1:${server.address().port}`;
});
after(() => server && server.close());

test('bot: FAQ khớp trả lời ngay không cần AI/DB', async () => {
    const t = await loginAs(walletUser);
    const r = await (await post('/api/chat/bot', t, { text: 'cách tải tài liệu lên' })).json();
    assert.equal(r.type, 'answer');
    assert.equal(r.source, 'faq');
});

test('bot: tra cứu tài liệu — user chỉ thấy file mình + public, không thấy file người khác', async () => {
    const t = await loginAs(walletUser);
    const r = await (await post('/api/chat/bot', t, { text: 'tìm tài liệu bao cao' })).json();
    assert.equal(r.type, 'answer');
    const names = (r.docs || []).map(d => d.fileName);
    assert.ok(names.includes('bao-cao-tai-chinh.pdf'), 'phải thấy file của mình');
    assert.ok(names.includes('bao-cao-cong-khai.pdf'), 'phải thấy file public');
    assert.ok(!names.includes('bao-cao-bi-mat.pdf'), 'KHÔNG được thấy file private của người khác');
});

test('bot: admin thấy cả file private của người khác', async () => {
    const t = await loginAs(walletAdmin);
    const r = await (await post('/api/chat/bot', t, { text: 'tìm tài liệu bao cao' })).json();
    const names = (r.docs || []).map(d => d.fileName);
    assert.ok(names.includes('bao-cao-bi-mat.pdf'), 'admin phải thấy file private');
});

test('bot: QUẢN LÝ (rank 2) cũng tra cứu được mọi tài liệu như admin', async () => {
    const t = await loginAs(walletManager);
    const r = await (await post('/api/chat/bot', t, { text: 'tìm tài liệu bao cao' })).json();
    const names = (r.docs || []).map(d => d.fileName);
    assert.ok(names.includes('bao-cao-bi-mat.pdf'), 'quản lý phải thấy file private');
});

test('bot: câu hỏi tự do → Gemini trả lời; AI lỗi + không có doc → escalate', async () => {
    const t = await loginAs(walletUser);
    aiShouldFail = false;
    const r1 = await (await post('/api/chat/bot', t, { text: 'hệ thống này hoạt động thế nào vậy' })).json();
    assert.equal(r1.type, 'answer');
    assert.equal(r1.source, 'ai');
    assert.equal(r1.answer, 'Đây là câu trả lời của AI');

    aiShouldFail = true;
    const r2 = await (await post('/api/chat/bot', t, { text: 'qwerty zxcvbn không liên quan gì' })).json();
    assert.equal(r2.type, 'escalate');
    aiShouldFail = false;
});

test('bot: AI lỗi nhưng có doc khớp → fallback liệt kê tài liệu', async () => {
    const t = await loginAs(walletUser);
    aiShouldFail = true;
    const r = await (await post('/api/chat/bot', t, { text: 'tìm tài liệu bao cao' })).json();
    assert.equal(r.type, 'answer');
    assert.equal(r.source, 'search');
    assert.ok(r.answer.includes('bao-cao-tai-chinh.pdf'));
    aiShouldFail = false;
});

test('bot: /escalate báo toàn bộ ADMIN + QUẢN LÝ, không báo user thường', async () => {
    const t = await loginAs(walletUser);
    notifs.length = 0;
    const r = await post('/api/chat/escalate', t, { text: 'tôi cần gặp người thật' });
    assert.equal(r.status, 200);
    const targets = notifs.map(n => n.address);
    assert.ok(targets.includes(walletAdmin.address.toLowerCase()));
    assert.ok(targets.includes(walletManager.address.toLowerCase()));
    assert.ok(!targets.includes(U), 'không báo cho user thường');
    assert.ok(notifs.every(n => n.type === 'chat_escalation'));
});

test('bot: từ chối không token + text trống', async () => {
    assert.equal((await fetch(`${baseUrl}/api/chat/bot`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 401);
    const t = await loginAs(walletUser);
    assert.equal((await post('/api/chat/bot', t, { text: '  ' })).status, 400);
});

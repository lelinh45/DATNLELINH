import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { ethers } from 'ethers';
import { createAuth } from '../auth.js';
import { createChat } from '../chat.js';

const JWT_SECRET = 'test-secret-chat';
const walletAdmin = ethers.Wallet.createRandom();
const walletUser = ethers.Wallet.createRandom();
const walletOther = ethers.Wallet.createRandom();
const walletManager = ethers.Wallet.createRandom();
const walletLocked = ethers.Wallet.createRandom();

// DB giả lập SupportMessage qua mảng — đủ các method chat.js dùng
const store = [];
let seq = 0;
const match = (m, q) =>
    (!q.wallet || m.wallet === q.wallet) &&
    (!q.from || m.from === q.from) &&
    (!q.readAt || m.readAt === q.readAt);
const fakeMessageModel = {
    create: async (doc) => {
        const d = { _id: `m${++seq}`, readAt: null, createdAt: Date.now() + seq, ...doc };
        store.push(d);
        return d;
    },
    find: (q) => ({
        sort: () => ({
            limit: () => ({
                lean: async () => store
                    .filter(m => match(m, q) && (!q.createdAt || m.createdAt > q.createdAt.$gt))
                    .sort((a, b) => a.createdAt - b.createdAt)
                    .slice(-500)
                    .map(m => ({ ...m }))
            })
        })
    }),
    updateMany: async (q, upd) => {
        let n = 0;
        for (const m of store) {
            if (match(m, q)) { Object.assign(m, upd.$set); n++; }
        }
        return { modifiedCount: n };
    },
    aggregate: async (pipeline) => {
        // Chỉ implement đúng pipeline chat.js dùng: sort createdAt desc → group wallet
        const sorted = [...store].sort((a, b) => b.createdAt - a.createdAt);
        const groups = new Map();
        for (const m of sorted) {
            if (!groups.has(m.wallet)) {
                groups.set(m.wallet, {
                    _id: m.wallet, lastText: m.text, lastFrom: m.from, lastAt: m.createdAt,
                    unread: m.from === 'user' && m.readAt == null ? 1 : 0
                });
            } else {
                const g = groups.get(m.wallet);
                if (m.from === 'user' && m.readAt == null) g.unread++;
            }
        }
        return [...groups.values()].sort((a, b) => b.lastAt - a.lastAt).slice(0, 200);
    }
};

const walletDb = new Map([
    [walletAdmin.address.toLowerCase(), { role: 'ADMIN', status: 'ACTIVE', roleGranted: true }],
    [walletManager.address.toLowerCase(), { role: 'QUẢN LÝ', status: 'ACTIVE', roleGranted: true }],
    [walletUser.address.toLowerCase(), { role: 'NHẬP LIỆU', status: 'ACTIVE', roleGranted: true }],
    [walletOther.address.toLowerCase(), { role: 'NHẬP LIỆU', status: 'ACTIVE', roleGranted: true }],
    [walletLocked.address.toLowerCase(), { role: 'NHẬP LIỆU', status: 'REVOKED', roleGranted: true }],
]);
const fakeWalletModel = { findOne: async ({ address }) => walletDb.get(address) || null };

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

before(async () => {
    const app = express();
    app.use(express.json());
    const auth = createAuth({ walletModel: fakeWalletModel, jwtSecret: JWT_SECRET });
    app.use('/api/auth', auth.router);
    app.use('/api/chat', createChat({ messageModel: fakeMessageModel, requireAuth: auth.requireAuth, getRoleRank: auth.getRoleRank }));
    server = app.listen(0);
    baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => server && server.close());

test('chat: từ chối request không token', async () => {
    const res = await fetch(`${baseUrl}/api/chat/messages`);
    assert.equal(res.status, 401);
});

test('chat: ví bị KHÓA (REVOKED) → 403 dù JWT + phiên còn hạn', async () => {
    const t = await loginAs(walletLocked);
    assert.ok(t, 'login vẫn cấp JWT cho ví bị khóa (khóa kiểm ở requireAuth)');
    const res = await fetch(`${baseUrl}/api/chat/messages`, {
        method: 'POST', headers: hdr(t), body: JSON.stringify({ text: 'Tôi vẫn chat được à?' })
    });
    assert.equal(res.status, 403);
});

test('chat: user gửi tin, chỉ thấy hội thoại của chính mình', async () => {
    const tUser = await loginAs(walletUser);
    const tOther = await loginAs(walletOther);
    await fetch(`${baseUrl}/api/chat/messages`, { method: 'POST', headers: hdr(tUser), body: JSON.stringify({ text: 'Xin chào admin' }) });
    await fetch(`${baseUrl}/api/chat/messages`, { method: 'POST', headers: hdr(tOther), body: JSON.stringify({ text: 'Tin của ví khác' }) });

    const mine = await (await fetch(`${baseUrl}/api/chat/messages`, { headers: hdr(tUser) })).json();
    assert.equal(mine.messages.length, 1);
    assert.equal(mine.messages[0].from, 'user');
    assert.equal(mine.messages[0].text, 'Xin chào admin');

    // User cố tình truyền wallet người khác → vẫn chỉ thấy của mình
    const spoof = await (await fetch(`${baseUrl}/api/chat/messages?wallet=${walletOther.address}`, { headers: hdr(tUser) })).json();
    assert.equal(spoof.messages.length, 1);
    assert.equal(spoof.messages[0].text, 'Xin chào admin');
});

test('chat: user không được xem conversations, admin được', async () => {
    const tUser = await loginAs(walletUser);
    const tAdmin = await loginAs(walletAdmin);
    const r1 = await fetch(`${baseUrl}/api/chat/conversations`, { headers: hdr(tUser) });
    assert.equal(r1.status, 403);
    const r2 = await fetch(`${baseUrl}/api/chat/conversations`, { headers: hdr(tAdmin) });
    assert.equal(r2.status, 200);
    const body = await r2.json();
    const c = body.conversations.find(x => x.wallet === walletUser.address.toLowerCase());
    assert.ok(c, 'phải có hội thoại của user');
    assert.equal(c.unread, 1);
});

test('chat: admin reply vào đúng hội thoại user, unread reset sau khi user đọc', async () => {
    const tUser = await loginAs(walletUser);
    const tAdmin = await loginAs(walletAdmin);
    const target = walletUser.address.toLowerCase();

    await fetch(`${baseUrl}/api/chat/messages`, {
        method: 'POST', headers: hdr(tAdmin),
        body: JSON.stringify({ text: 'Đã nhận yêu cầu', toWallet: target })
    });

    const adminView = await (await fetch(`${baseUrl}/api/chat/messages?wallet=${target}`, { headers: hdr(tAdmin) })).json();
    assert.equal(adminView.messages.length, 2);
    assert.equal(adminView.messages[1].from, 'admin');

    // Admin GET đã đánh dấu tin user là đã đọc
    const convos = await (await fetch(`${baseUrl}/api/chat/conversations`, { headers: hdr(tAdmin) })).json();
    assert.equal(convos.conversations.find(x => x.wallet === target).unread, 0);

    // User đọc → tin admin được đánh dấu read
    const userView = await (await fetch(`${baseUrl}/api/chat/messages`, { headers: hdr(tUser) })).json();
    assert.equal(userView.messages.length, 2);
    assert.equal(userView.messages[1].from, 'admin');
    const convos2 = await (await fetch(`${baseUrl}/api/chat/conversations`, { headers: hdr(tAdmin) })).json();
    const c2 = convos2.conversations.find(x => x.wallet === target);
    assert.equal(c2.lastFrom, 'admin');
});

test('chat: admin không truyền wallet/toWallet → chat như user vào hội thoại của mình', async () => {
    const tAdmin = await loginAs(walletAdmin);
    // Widget admin gọi không kèm wallet — trước đây bị 400 "Admin cần tham số wallet"
    const res = await fetch(`${baseUrl}/api/chat/messages`, { headers: hdr(tAdmin) });
    assert.equal(res.status, 200);
    const send = await fetch(`${baseUrl}/api/chat/messages`, {
        method: 'POST', headers: hdr(tAdmin), body: JSON.stringify({ text: 'Admin tự chat thử' })
    });
    assert.equal(send.status, 200);
    const mine = await (await fetch(`${baseUrl}/api/chat/messages`, { headers: hdr(tAdmin) })).json();
    assert.ok(mine.messages.some(m => m.text === 'Admin tự chat thử' && m.from === 'user'));
});

test('chat: validate input — text trống, toWallet sai, quá dài bị cắt', async () => {
    const tUser = await loginAs(walletUser);
    const tAdmin = await loginAs(walletAdmin);

    const empty = await fetch(`${baseUrl}/api/chat/messages`, { method: 'POST', headers: hdr(tUser), body: JSON.stringify({ text: '   ' }) });
    assert.equal(empty.status, 400);

    const badTo = await fetch(`${baseUrl}/api/chat/messages`, { method: 'POST', headers: hdr(tAdmin), body: JSON.stringify({ text: 'hi', toWallet: 'abc' }) });
    assert.equal(badTo.status, 400);

    const long = await fetch(`${baseUrl}/api/chat/messages`, { method: 'POST', headers: hdr(tUser), body: JSON.stringify({ text: 'x'.repeat(3000) }) });
    const longBody = await long.json();
    assert.equal(longBody.message.text.length, 2000);
});

test('chat: QUẢN LÝ (rank 2) cũng xem/reply được hội thoại như admin', async () => {
    const tManager = await loginAs(walletManager);
    const tUser = await loginAs(walletUser);

    // Manager xem được danh sách hội thoại (trước đây chỉ ADMIN)
    const convos = await fetch(`${baseUrl}/api/chat/conversations`, { headers: hdr(tManager) });
    assert.equal(convos.status, 200);

    // Manager reply vào hội thoại của user
    const reply = await fetch(`${baseUrl}/api/chat/messages`, {
        method: 'POST', headers: hdr(tManager),
        body: JSON.stringify({ text: 'Quản lý trả lời đây', toWallet: walletUser.address })
    });
    assert.equal(reply.status, 200);
    const rb = await reply.json();
    assert.equal(rb.message.from, 'admin');
    assert.equal(rb.message.wallet ?? rb.message, rb.message);

    // User đọc được tin manager reply
    const view = await (await fetch(`${baseUrl}/api/chat/messages`, { headers: hdr(tUser) })).json();
    assert.ok(view.messages.some(m => m.text === 'Quản lý trả lời đây' && m.from === 'admin'));
});

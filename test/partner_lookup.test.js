import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const partnerModel = fs.readFileSync(path.join(ROOT, 'models/PartnerDocument.js'), 'utf8');
const web3 = fs.readFileSync(path.join(ROOT, 'assets/js/web3Service.js'), 'utf8');

// Tài liệu đối tác (up qua /api/v1 bằng API key) trước đây "vô hình" với
// tra cứu/so sánh: lookup chỉ tìm Batch, PartnerDocument không lưu
// chunkHashes. Fix: partner docs tham gia đủ 3 lớp tra cứu.

test('model: PartnerDocument có field chunkHashes', () => {
    assert.match(partnerModel, /chunkHashes:\s*\[String\]/);
});

test('server: /api/v1/documents tính + lưu chunkHashes khi upload', () => {
    const block = server.match(/app\.post\('\/api\/v1\/documents'[\s\S]*?res\.json\(\{ success: true, documentId/)?.[0] || '';
    assert.match(block, /computeChunkHashesBuffer\(req\.file\.buffer\)/);
    assert.match(block, /chunkHashes/);
});

test('server: computeChunkHashesBuffer dùng cùng tham số CTPH với frontend', () => {
    const srv = server.match(/function computeChunkHashesBuffer[\s\S]*?\n}/)?.[0] || '';
    const fe = web3.match(/async computeChunkHashes[\s\S]*?\n    \}/)?.[0] || '';
    for (const [k, v] of [['WINDOW', '64'], ['MIN', '4096'], ['MAX', '1 << 18'], ['TRIG', '16383']]) {
        assert.ok(srv.includes(`${k} = ${v}`) || srv.includes(`${k}=${v}`), `server thiếu ${k}=${v}`);
        assert.ok(fe.includes(`${k} = ${v}`) || fe.includes(`${k}=${v}`), `frontend thiếu ${k}=${v}`);
    }
    // Cùng ngưỡng chunk: rolling & TRIG, cắt tại MAX
    assert.match(srv, /rolling & TRIG/);
    assert.match(fe, /rolling & TRIG/);
});

test('server: /api/documents/lookup tra cả PartnerDocument (hash + tên)', () => {
    const block = server.match(/app\.get\('\/api\/documents\/lookup'[\s\S]*?res\.json\(\{ success: true, byHash/)?.[0] || '';
    assert.ok((block.match(/PartnerDocument\.find/g) || []).length >= 2,
        'lookup phải tìm PartnerDocument cả theo hash lẫn theo tên');
    assert.match(block, /isPartner:\s*true/);
});

test('server: /api/documents/lookup-similar chấm điểm cả PartnerDocument', () => {
    const block = server.match(/app\.post\('\/api\/documents\/lookup-similar'[\s\S]*?res\.json\(\{ success: true, matches/)?.[0] || '';
    assert.match(block, /PartnerDocument\.find\(\{ chunkHashes/);
    assert.match(block, /isPartner:\s*true/);
});

test('server: /api/documents/:docId/status fallback sang PartnerDocument', () => {
    const block = server.match(/app\.get\('\/api\/documents\/:docId\/status'[\s\S]*?res\.json/)?.[0] || '';
    assert.match(block, /PartnerDocument\.findOne\(\{ docId \}\)/);
});

// File <4KB: rolling CTPH không cắt được → chỉ 1 chunk = hash toàn file,
// "sửa nhẹ" không bao giờ match. Cả 2 phía phải chia cố định 64B/đoạn.
test('chunk-hash: file nhỏ (<MIN) chia cố định 64B ở cả frontend lẫn server', () => {
    assert.match(web3, /buf\.length < MIN[\s\S]*?s \+= 64/);
    assert.match(server, /u8\.length < MIN[\s\S]*?s \+= 64/);
});

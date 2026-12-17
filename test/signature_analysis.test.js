import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import { analyzeSignatures } from '../signatureAnalysis.js';
import { sealDomain, sealMessage, SEAL_TYPES } from '../sealVerify.js';

// Phân tích chữ ký số XUYÊN tài liệu: đối chiếu PendingSignature (Mongo)
// với trạng thái on-chain để bắt các bất thường — chữ ký giả, người ký
// không đúng danh sách, tự ký tài liệu mình, metadata cũ, tái sử dụng
// chữ ký cho nội dung trùng, doc không còn trên chain.

const CHAIN_ID = 31337n;
const CONTRACT = '0x86F521B177Fc701F2ec3cdE274759C376c92522F';
const OPTS = { chainId: CHAIN_ID, verifyingContract: CONTRACT };

const wSigner = ethers.Wallet.createRandom();
const wSigner2 = ethers.Wallet.createRandom();
const wUploader = ethers.Wallet.createRandom();

function makeDoc(over = {}) {
    return {
        fileHash: 'a'.repeat(64),
        ipfsURI: 'ipfs://doc1',
        expiresAt: 0,
        previousDocId: '',
        uploader: wUploader.address,
        requiredSigners: [wSigner.address, wSigner2.address],
        requiredThreshold: 2,
        isSealed: false,
        isRevoked: false,
        ...over
    };
}

async function sign(wallet, docId, fileHash, ipfsURI = 'ipfs://x', expiresAt = 0, previousDocId = '') {
    const domain = sealDomain(CHAIN_ID, CONTRACT);
    const message = sealMessage(docId, fileHash, ipfsURI, expiresAt, previousDocId);
    return wallet.signTypedData(domain, SEAL_TYPES, message);
}

function sigRow(docId, wallet, signature, over = {}) {
    return {
        docId,
        signerAddress: wallet.address.toLowerCase(),
        signature,
        ...over
    };
}

test('chữ ký hợp lệ đầy đủ → không anomaly, stats đúng', async () => {
    const doc = makeDoc();
    const s1 = await sign(wSigner, 'doc1', doc.fileHash, doc.ipfsURI);
    const s2 = await sign(wSigner2, 'doc1', doc.fileHash, doc.ipfsURI);
    const sigs = [sigRow('doc1', wSigner, s1), sigRow('doc1', wSigner2, s2)];
    const docs = new Map([['doc1', doc]]);

    const r = analyzeSignatures(sigs, docs, OPTS);
    assert.equal(r.anomalies.length, 0);
    assert.equal(r.stats.totalSignatures, 2);
    assert.equal(r.stats.documents, 1);
    assert.equal(r.stats.uniqueSigners, 2);
    assert.equal(r.signers.length, 2);
});

test('chữ ký recover ra địa chỉ khác signerAddress → bad_signature', async () => {
    const doc = makeDoc();
    // Ký hợp lệ nhưng cho docId/nội dung KHÁC → recover ra địa chỉ lạ
    const wrong = await sign(wSigner, 'doc_khac', 'b'.repeat(64), 'ipfs://khac');
    const sigs = [sigRow('doc1', wSigner, wrong)];
    const docs = new Map([['doc1', doc]]);

    const r = analyzeSignatures(sigs, docs, OPTS);
    const bad = r.anomalies.find(a => a.type === 'bad_signature');
    assert.ok(bad, 'phải flag bad_signature');
    assert.equal(bad.docId, 'doc1');
    assert.equal(bad.signer, wSigner.address.toLowerCase());
});

test('chữ ký méo định dạng → bad_signature', async () => {
    const doc = makeDoc();
    const sigs = [sigRow('doc1', wSigner, '0x' + 'ab'.repeat(65))];
    const docs = new Map([['doc1', doc]]);

    const r = analyzeSignatures(sigs, docs, OPTS);
    assert.ok(r.anomalies.some(a => a.type === 'bad_signature'));
});

test('người ký không nằm trong requiredSigners on-chain → not_required_signer', async () => {
    const doc = makeDoc({ requiredSigners: [wSigner2.address] });
    const s = await sign(wSigner, 'doc1', doc.fileHash, doc.ipfsURI);
    const sigs = [sigRow('doc1', wSigner, s)];
    const docs = new Map([['doc1', doc]]);

    const r = analyzeSignatures(sigs, docs, OPTS);
    assert.ok(r.anomalies.some(a => a.type === 'not_required_signer'));
});

test('người ký == uploader → self_signed', async () => {
    const doc = makeDoc({ uploader: wSigner.address, requiredSigners: [wSigner.address] });
    const s = await sign(wSigner, 'doc1', doc.fileHash, doc.ipfsURI);
    const sigs = [sigRow('doc1', wSigner, s)];
    const docs = new Map([['doc1', doc]]);

    const r = analyzeSignatures(sigs, docs, OPTS);
    assert.ok(r.anomalies.some(a => a.type === 'self_signed'));
});

test('snapshot fileHash cũ khác hash on-chain hiện tại → stale_metadata', async () => {
    const doc = makeDoc({ fileHash: 'c'.repeat(64) });
    // Chữ ký phải khớp docHash hiện tại thì mới recover đúng → ký theo hash MỚI
    const s = await sign(wSigner, 'doc1', doc.fileHash, doc.ipfsURI);
    const sigs = [sigRow('doc1', wSigner, s, { fileHash: 'a'.repeat(64) })];
    const docs = new Map([['doc1', doc]]);

    const r = analyzeSignatures(sigs, docs, OPTS);
    assert.ok(r.anomalies.some(a => a.type === 'stale_metadata'));
});

test('cùng ví ký cùng nội dung trên 2 docId khác nhau → content_reuse', async () => {
    const hash = 'd'.repeat(64);
    const docA = makeDoc({ fileHash: hash });
    const docB = makeDoc({ fileHash: hash, ipfsURI: 'ipfs://docB' });
    const sA = await sign(wSigner, 'docA', hash, docA.ipfsURI);
    const sB = await sign(wSigner, 'docB', hash, docB.ipfsURI);
    const sigs = [
        sigRow('docA', wSigner, sA),
        sigRow('docB', wSigner, sB)
    ];
    const docs = new Map([['docA', docA], ['docB', docB]]);

    const r = analyzeSignatures(sigs, docs, OPTS);
    const reuse = r.anomalies.filter(a => a.type === 'content_reuse');
    assert.ok(reuse.length >= 1, 'phải flag content_reuse');
    assert.deepEqual(new Set(reuse.map(a => a.signer)), new Set([wSigner.address.toLowerCase()]));
});

test('cùng nội dung nhưng KHÁC ví ký → không content_reuse', async () => {
    const hash = 'e'.repeat(64);
    const docA = makeDoc({ fileHash: hash });
    const docB = makeDoc({ fileHash: hash, ipfsURI: 'ipfs://docB' });
    const sA = await sign(wSigner, 'docA', hash, docA.ipfsURI);
    const sB = await sign(wSigner2, 'docB', hash, docB.ipfsURI);
    const sigs = [sigRow('docA', wSigner, sA), sigRow('docB', wSigner2, sB)];
    const docs = new Map([['docA', docA], ['docB', docB]]);

    const r = analyzeSignatures(sigs, docs, OPTS);
    assert.equal(r.anomalies.filter(a => a.type === 'content_reuse').length, 0);
});

test('docId không còn trên chain → doc_unavailable, bỏ qua check chain', async () => {
    const s = await sign(wSigner, 'ghost', 'f'.repeat(64), 'ipfs://ghost');
    const sigs = [sigRow('ghost', wSigner, s)];
    const docs = new Map(); // không có doc

    const r = analyzeSignatures(sigs, docs, OPTS);
    assert.ok(r.anomalies.some(a => a.type === 'doc_unavailable' && a.docId === 'ghost'));
    // Không được flag bad_signature/not_required vì không có gì để đối chiếu
    assert.equal(r.anomalies.filter(a => a.type !== 'doc_unavailable').length, 0);
});

test('signers summary: gộp docCount + docIds per ví', async () => {
    const hash = '1'.repeat(64);
    const docA = makeDoc({ fileHash: hash });
    const docB = makeDoc({ fileHash: '2'.repeat(64), ipfsURI: 'ipfs://b' });
    const sA = await sign(wSigner, 'docA', hash, docA.ipfsURI);
    const sB = await sign(wSigner, 'docB', docB.fileHash, docB.ipfsURI);
    const sB2 = await sign(wSigner2, 'docB', docB.fileHash, docB.ipfsURI);
    const sigs = [sigRow('docA', wSigner, sA), sigRow('docB', wSigner, sB), sigRow('docB', wSigner2, sB2)];
    const docs = new Map([['docA', docA], ['docB', docB]]);

    const r = analyzeSignatures(sigs, docs, OPTS);
    const me = r.signers.find(s => s.address === wSigner.address.toLowerCase());
    assert.equal(me.docCount, 2);
    assert.deepEqual(new Set(me.docIds), new Set(['docA', 'docB']));
});

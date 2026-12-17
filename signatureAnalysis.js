// =====================================================================
// Phân tích chữ ký số XUYÊN tài liệu — pure module, test được không cần
// chain. Route /api/signatures/analysis (server.js) nạp PendingSignature
// + doc on-chain rồi gọi analyzeSignatures ở đây.
//
// Mục tiêu: bắt các bất thường mà kiểm tra per-doc không thấy —
// chữ ký giả, người ký ngoài danh sách, tự ký, metadata cũ, tái sử dụng
// chữ ký cho nội dung trùng lặp, doc không còn trên chain.
// Giới hạn: chỉ phân tích chữ ký PENDING (chưa seal) — chữ ký đã seal
// on-chain không emit địa chỉ từng người nên không truy vết được.
// =====================================================================
import { sealDomain, sealMessage, SEAL_TYPES, recoverSealSigner } from './sealVerify.js';

const lc = (a) => String(a || '').toLowerCase();

function pushAnomaly(list, type, severity, docId, signer, detail) {
    list.push({ type, severity, docId, signer: lc(signer), detail });
}

// sigs: [{docId, signerAddress, signature, fileHash?, ipfsURI?, createdAt?}]
// docs: Map<docId, doc|null> — doc = {fileHash, ipfsURI, expiresAt,
//   previousDocId, uploader, requiredSigners[], requiredThreshold,
//   isSealed, isRevoked}; null/undefined = không đọc được trên chain.
// opts: {chainId, verifyingContract}
export function analyzeSignatures(sigs, docs, opts = {}) {
    const anomalies = [];
    const signers = new Map(); // address -> {address, docCount:Set, docIds:Set}
    const domain = sealDomain(BigInt(opts.chainId || 0), opts.verifyingContract);

    // content_reuse: gom (signer, fileHash) -> Set<docId>
    const contentUse = new Map();

    for (const s of sigs || []) {
        const docId = String(s.docId || '');
        const signer = lc(s.signerAddress);
        if (!signer) continue;

        // Thống kê per-signer
        if (!signers.has(signer)) signers.set(signer, { address: signer, docIds: new Set() });
        signers.get(signer).docIds.add(docId);

        const doc = docs instanceof Map ? docs.get(docId) : docs?.[docId];
        if (!doc) {
            pushAnomaly(anomalies, 'doc_unavailable', 'high', docId, signer,
                'docId không còn đọc được trên chain — chữ ký mất đối tượng đối chiếu');
            continue;
        }

        // 1. Recover chữ ký — sai message/signer/format đều lộ ở đây
        let recovered = null;
        try {
            if (opts.chainId && opts.verifyingContract) {
                const message = sealMessage(docId, doc.fileHash, doc.ipfsURI,
                    doc.expiresAt, doc.previousDocId);
                recovered = lc(recoverSealSigner(domain, message, s.signature));
            }
        } catch (e) { recovered = null; }
        if (!recovered || recovered !== signer) {
            pushAnomaly(anomalies, 'bad_signature', 'high', docId, signer,
                'chữ ký không recover ra đúng địa chỉ người ký đã khai (sai nội dung/metric hoặc bị sửa trong DB)');
            // Chữ ký hỏng thì các check còn lại vô nghĩa — bỏ qua
            continue;
        }

        // 2. Người ký phải nằm trong requiredSigners on-chain
        const required = (doc.requiredSigners || []).map(lc);
        if (required.length && !required.includes(signer)) {
            pushAnomaly(anomalies, 'not_required_signer', 'high', docId, signer,
                'người ký không nằm trong danh sách requiredSigners của tài liệu on-chain');
        }

        // 3. Tự ký: uploader tự là 1 trong người duyệt → mất tính độc lập
        if (lc(doc.uploader) === signer) {
            pushAnomaly(anomalies, 'self_signed', 'medium', docId, signer,
                'uploader tự ký tài liệu của chính mình — đa chữ ký không còn ý nghĩa phê duyệt độc lập');
        }

        // 4. Snapshot metadata lúc ký phải khớp trạng thái on-chain hiện tại
        if (s.fileHash && doc.fileHash && lc(s.fileHash) !== lc(doc.fileHash)) {
            pushAnomaly(anomalies, 'stale_metadata', 'medium', docId, signer,
                'fileHash lúc ký khác hash on-chain hiện tại — tài liệu có thể đã bị thay metadata');
        }

        // 5. Ghi nhận (signer, fileHash) để detect tái sử dụng nội dung
        const fh = lc(doc.fileHash);
        if (fh) {
            const key = `${signer}|${fh}`;
            if (!contentUse.has(key)) contentUse.set(key, new Set());
            contentUse.get(key).add(docId);
        }
    }

    // 6. content_reuse: cùng ví ký cùng nội dung trên ≥2 docId khác nhau
    for (const [key, docIds] of contentUse) {
        if (docIds.size < 2) continue;
        const [signer] = key.split('|');
        for (const docId of docIds) {
            pushAnomaly(anomalies, 'content_reuse', 'medium', docId, signer,
                `cùng ví ký nội dung trùng (fileHash giống hệt) trên ${docIds.size} tài liệu khác nhau — nghi replay/chia sẻ chữ ký`);
        }
    }

    const signerList = [...signers.values()]
        .map(s => ({ address: s.address, docCount: s.docIds.size, docIds: [...s.docIds] }))
        .sort((a, b) => b.docCount - a.docCount);

    const docSet = new Set((sigs || []).map(s => s.docId));
    return {
        stats: {
            totalSignatures: (sigs || []).length,
            documents: docSet.size,
            uniqueSigners: signers.size,
            anomalies: anomalies.length
        },
        anomalies,
        signers: signerList
    };
}

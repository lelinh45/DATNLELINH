# Hướng dẫn bảo vệ đồ án — Hệ thống toàn vẹn dữ liệu Blockchain

> Tài liệu ôn tập cho hội đồng: kiến trúc, luồng xử lý, giải thích kỹ thuật,
> kết quả kiểm thử thực tế và bộ câu hỏi – trả lời mẫu.
> Mọi số liệu/test dưới đây đều đã chạy thật trên repo `master` (commit `ab5aa6e`).

---

## PHẦN 1 — TỔNG QUAN SẢN PHẨM

### 1.1. Bài toán

Lưu trữ tài liệu số tập trung (server công ty, Google Drive, NAS) có 3 rủi ro nền tảng:

1. **Người quản trị có thể sửa/xóa dữ liệu** mà không để lại bằng chứng.
2. **Nội dung file bị thay đổi lén** (giả mạo văn bản pháp lý, hợp đồng, bằng cấp).
3. **Không chứng minh được** "file này là bản gốc, ai đóng dấu, lúc nào".

### 1.2. Giải pháp

Hệ thống **đóng dấu bất biến** (immutable notarization):

- **SHA-256 hash** của file được ghi **on-chain** (Ethereum Sepolia) — không ai sửa được.
- **Nội dung file** mã hóa AES-256 → lưu **IPFS** (Pinata) — server không đọc được plaintext.
- **MongoDB** chỉ giữ metadata off-chain (batch, chữ ký pending, API key, ví) — *không phải nguồn sự thật*.
- Khi **verify**: băm lại file → so với hash on-chain → lệch = giả mạo; khớp = nguyên vẹn.
- Tính năng mở rộng: **versioning** (v1→v2→v3), **hạn hiệu lực** (expiresAt), **multi-sig** (nhiều chữ ký EIP-712), **thu hồi** (revoke), **phân quyền RBAC**, **cổng đối tác B2B** (API key).

### 1.3. Tech stack

| Tầng | Công nghệ | Vai trò |
|---|---|---|
| Smart Contract | Solidity ~0.8, Hardhat, OpenZeppelin | Lưu hash + metadata bất biến, RBAC, multi-sig |
| Blockchain | Ethereum **Sepolia** testnet | `0x86F521B177Fc701F2ec3cdE274759C376c92522F` |
| Frontend | HTML/CSS/Tailwind CDN + vanilla ES6 modules | 3 trang: `index.html`, `verify.html`, `partner.html` |
| Backend | Node.js + Express | REST API, auth, upload, verify forensic, partner API |
| Database | MongoDB (Mongoose) | Metadata off-chain |
| Storage | IPFS qua Pinata | File mã hóa + manifest Merkle |
| Ví | MetaMask (EIP-1193) | Ký giao dịch + chữ ký EIP-712 |
| AI | Gemini API | Báo cáo pháp y khi phát hiện giả mạo |

---

## PHẦN 2 — KIẾN TRÚC & LUỒNG XỬ LÝ

### 2.1. Sơ đồ tổng thể

```
┌─────────────┐   upload file    ┌──────────────┐   pin file   ┌─────────┐
│  Trình duyệt │ ───────────────► │  Backend API │ ───────────► │  Pinata │
│ (MetaMask)   │                  │  (Express)   │              │  (IPFS) │
└──────┬───────┘                  └──────┬───────┘              └─────────┘
       │ ký 1 lần EIP-712                 │ lưu metadata
       ▼                                  ▼
┌─────────────┐                  ┌──────────────┐
│ Smart       │                  │   MongoDB    │
│ Contract    │                  │ (off-chain)  │
│ (Sepolia)   │                  └──────────────┘
└─────────────┘
```

**Nguyên tắc vàng: chain là nguồn sự thật.** MongoDB lỗi/không có → verify vẫn chạy
được vì đọc trực tiếp `eth_call`. Ngược lại, dữ liệu chỉ có trên Mongo (chưa lên
chain) không được coi là "đã đóng dấu".

### 2.2. Luồng UPLOAD (đã test thật)

```
1. User chọn file(s) → SHA-256 từng file (CryptoJS, client-side)
2. Pre-check: contract.getDocIdByHash + quét event DocumentAddedV2
   → phát hiện trùng nội dung → bảng xung đột cho user quyết định
3. Modal bảo mật: nhập khóa AES chung, chọn private/public,
   hạn hiệu lực, tùy chọn multi-sig
4. Mã hóa AES-256 → upload .enc lên Pinata → nhận ipfsCID + documentId
5. Tính chunk-hash (fuzzy CTPH) cho verify "sửa nhẹ"
6. Manifest JSON {batchId, merkleRoot, files[]} → pin IPFS
7. KÝ 1 LẦN: addDocumentsV2(ids[], hashes[], uris[], prevIds[], expiresAts[])
   - Batch thường: mọi doc sealed=true ngay
   - Multi-sig (1 file): addDocumentV2 với requiredSigners/threshold
     → doc ở trạng thái PENDING, chờ sealDocument
8. Lưu batch vào MongoDB (files, docId, ipfsCID, txHash, uploader)
9. Hiển thị "Khắc Chuỗi Thành Công" + danh sách docId
```

**Vì sao Merkle root?** Nén N file hash thành 1 root → manifest trên IPFS chứng
minh "file này thuộc lô X" mà không cần lưu N bản ghi riêng. Batch 100 file vẫn
chỉ 1 transaction ký.

### 2.3. Luồng VERIFY (trang Truy xuất + verify.html công khai)

```
1. User chọn file HOẶC nhập docId thủ công
2. SHA-256 file → getDocument(docId) on-chain → so sánh hash
3. Khớp → "KHỚP 100%" + cảnh báo trạng thái pháp lý:
   - HẾT HẠN (expiresAt < now)
   - ĐA CHỮ KÝ — CHƯA SEAL (isSealed=false, threshold>0, đếm pendingCount)
   - ĐÃ CÓ BẢN MỚI KẾ THỪA (getSuccessor ≠ "")
   - ĐÃ BỊ THU HỒI (isRevoked)
   - ĐÂY LÀ BẢN CŨ (lineage từ replacesDocId trong Mongo)
4. Lệch → PHÁT HIỆN GIẢ MẠO:
   - Tải bản gốc từ IPFS gateway → diff text từng đoạn
   - Phát hiện ký tự Unicode giả mạo (homoglyph: Cyrillic '' vs Latin 'a'...)
   - So sánh ảnh (nếu PDF/ảnh) → image diff base64
   - Gọi Gemini (timeout 10s) → aiReport pháp y tiếng Việt
   - Webhook B2B fire-and-forget nếu doc thuộc API key đối tác
5. Fuzzy fallback: file đổi tên/sửa nhẹ vẫn tìm được qua chunk-hash
   (lookup-similar) — bắt được "sửa 1 đoạn giữa file"
```

### 2.4. Luồng MULTI-SIG (điểm cộng lớn khi bảo vệ)

```
Upload: addDocumentV2(..., requiredSigners=[A,B], requiredThreshold=2)
        → isSealed=false → trạng thái PENDING

Mỗi signer:
  signPendingSeal(docId):
    - Đọc doc on-chain (fileHash, ipfsURI, expiresAt, previousDocId)
    - Ký EIP-712 DocumentSeal {docHash, documentId, fileHash, ipfsURI,
      expiresAt, previousDocId} — domain {name:'DataIntegrity', version:'2',
      chainId, verifyingContract}
    - POST /api/documents/:docId/signatures → server verify chữ ký
      (recover signer ∈ requiredSigners, chưa trùng) → lưu PendingSignature

Khi đủ threshold:
  sealPendingSeal(docId):
    - GET signatures → contract.sealDocument(docId, sigs[])
    - Contract tự recover + verify từng chữ ký EIP-712 → isSealed=true
    - Ai cũng gọi được seal — chữ ký đã nằm sẵn, không cần signer online
```

**Giải thích được nếu hội đồng hỏi:** chữ ký EIP-712 cam kết toàn bộ metadata
on-chain — sửa 1 field (kể cả expiresAt) là chữ ký vô hiệu. Server chỉ là
"bưu điện" lưu chữ ký; contract mới là trọng tài verify.

### 2.5. Luồng VERSIONING + EXPIRY + REVOKE

- **Versioning**: upload file mới chọn "Thay thế: <docId cũ>" →
  `previousDocId` on-chain; contract `_checkPreviousDoc` chặn phân nhánh
  (1 doc chỉ 1 successor). Verify doc cũ → cảnh báo "ĐÃ CÓ BẢN MỚI".
- **Expiry**: `expiresAt` epoch giây; quá hạn doc vẫn nguyên vẹn nhưng bị gắn
  cờ HẾT HẠN — pháp lý vẫn chứng minh được "đúng bản gốc, nhưng hết hiệu lực".
- **Revoke**: `revokeDocument(docId, reason)` — hash vẫn tra được nhưng
  `isRevoked=true` + `revocationReason` (nếu doc có successor, lý do gợi ý
  sẵn "Thay thế bởi <docId>" → con trỏ bất biến v1→v2). Quyền: ADMIN mọi doc,
  QUẢN LÝ doc của ví không-ADMIN, NHẬP LIỆU không thu hồi.

### 2.6. Phân quyền 2 lớp

```
ON-CHAIN (contract.userRoles):        OFF-CHAIN (Mongo Wallets):
  3 = ADMIN    (deployer)               ADMIN HỆ THỐNG — quản trị toàn bộ
  2 = QUẢN LÝ                            QUẢN LÝ        — duyệt ví, thu hồi doc
  1 = NHẬP LIỆU                          NHẬP LIỆU      — chỉ upload
  0 = chưa cấp / BỊ KHÓA                  NGƯỜI XEM      — chỉ đọc (rank 0 + DB flag)
                                       pending/rejected — ví chờ admin duyệt
```

- `canUpload` modifier chặn upload khi role < 1 ngay trong contract.
- API nhạy cảm: `requireAuth` (JWT) + `requireRole` + `requireStepUp`
  (ký lại challenge cho thao tác nguy hiểm: duyệt phiên, đổi email...).
- Private-key API: route `/key` bị chặn `requireViewer` — **viewer không bao
  giờ đọc được key** kể cả admin (test 403 tuyệt đối trong e2e).

### 2.7. Xác thực ví (không password)

```
Login:  server phát nonce → MetaMask ký personal_sign(nonce)
        → server recover địa chỉ → khớp ví đã đăng ký → cấp JWT (24h)
        → JWT gắn cứng địa chỉ ví (authAddress) — đổi ví phải login lại

Device session: mỗi trình duyệt 1 deviceId → admin duyệt/từ chối trong
                tab pending → duyệt xong mới vào app (chống truy cập lạ)

Ví đổi/ngắt: window.ethereum 'accountsChanged' → so lowercase 2 vế
             → khác → xóa JWT + reload (đã test bằng event giả)
Sai mạng:   'chainChanged' → ≠ Sepolia → toast cảnh báo, không reload
```

---

## PHẦN 3 — BẢO MẬT & MÃ HÓA

| Lớp | Cơ chế | Giải thích |
|---|---|---|
| Toàn vẹn file | SHA-256 client-side → on-chain | Băm 1 lần, không thể sửa ngược |
| Bí mật nội dung | AES-256 (CryptoJS) trước IPFS | Server/IPFS chỉ thấy ciphertext `.enc` |
| Self-custody | User tự đặt pass, server không escrow | Quên pass = mất file — nói rõ trong UI |
| Chữ ký doc | EIP-712 typed data | Cam kết có cấu trúc, không replay sang doc khác |
| Auth | Challenge personal_sign → JWT | Không lưu private key/password server |
| API B2B | `x-api-key` header, server lưu **hash** key | Key chỉ hiện 1 lần, thu hồi = xóa hash |
| Rate limit | `sigLimiter`, `verifyLimiter` | Chống brute-force sign/verify |
| Input | `DOC_ID_RE` whitelist, escape HTML (`esc()`) | Chống injection/XSS |
| AI timeout | `Promise.race` 10s | Gemini chậm/treo không giữ request verify |

**Câu hỏi hay gặp — "Admin độc hại?"**: Admin chỉ phân quyền + thu hồi.
Hash on-chain bất biến — muốn sửa phải chiếm consensus Ethereum
(trên Sepolia ~không khả thi, mainnet càng không). MongoDB bị xóa →
verify on-chain vẫn đúng; chỉ mất tiện ích off-chain.

---

## PHẦN 4 — KẾT QUẢ KIỂM THỬ THỰC TẾ

> Tất cả chạy trên `master` mới nhất, mongo LOCAL (không đụng Atlas),
> transaction THẬT trên Sepolia.

### 4.1. Unit + API

| Suite | Kết quả |
|---|---|
| `npm test` (unit + regression audit) | **130/130 PASS** |
| `_e2e_safe.mjs` — auth challenge, RBAC rank-0 chặn mọi API, private-key 403, viewer limits, pending approve/reject, step-up, JWT giả 401 | **68/68 PASS** |

### 4.2. Functional end-to-end (probe_full + probe_fix + probe_risks)

Mock MetaMask được nâng cấp: ký `personal_sign`, `eth_signTypedData_v4`,
và **`eth_sendTransaction` ký + broadcast tx thật** bằng private key deployer.

| Chức năng | Bằng chứng |
|---|---|
| Upload batch 2 file → IPFS → `addDocumentsV2` | "Khắc Chuỗi Thành Công", 2 doc `sealed=true` on-chain |
| Upload multi-sig threshold=1 | on-chain `sealed=false, threshold=1` |
| Ký EIP-712 + Nộp seal → `sealDocument` | sau seal `sealed=true` on-chain |
| Thu hồi → `revokeDocument` + sync Mongo | `isRevoked=true` on-chain |
| API key tạo + thu hồi | token `sk_live_…` hiện 1 lần, DB `REVOKED` |
| Roles: NGƯỜI XEM + NHẬP LIỆU | `userRoles(addr)=1` on-chain; cấp lại báo "trùng lặp" đúng |
| Lưu RPC config / Settings / Template / Theme | Swal thành công cả 4 |
| verify.html: lookup hash → verify on-chain | "NỘI DUNG KHỚP BẢN GHI BLOCKCHAIN" |
| partner.html: login API key → upload doc → list | doc xuất hiện trong danh sách |
| Verify warnings H1 (ĐA CHỮ KÝ x/y, HẾT HẠN, ĐÃ CÓ BẢN MỚI) | hiện đúng trong popup KHỚP 100% |
| Wallet listeners H2 (đổi ví→logout+reload, sai mạng→toast) | event giả bắn thật |
| AI forensic M4 (Gemini) | báo cáo pháp y thật, ~10.5s, không treo |

### 4.3. UI/UX sweep (Puppeteer)

- 10 tab × light/dark × 1440px + 390px mobile + verify/partner
- Check tự động: `scrollWidth === clientWidth`, mọi button/input
  `scrollIntoView` tới được, cột cuối bảng trong vùng nhìn 1440px
- Kết quả: **0 tràn ngang, 0 phần tử unreachable, 0 cột bị xén, 0 pageerror**
- Đã sửa: mobile cắt khung, header cắt tiêu đề, bảng tràn cột, RPC default
  sai mạng, khoảng trống thừa, icon theme (artifact test)

### 4.4. Contract audit đã fix (commit df82dc0)

| Mã | Vấn đề | Fix |
|---|---|---|
| C1 | START_BLOCK sai → event scan hụt | `START_BLOCK: 12222212` trong config.js |
| H1 | Verify không cảnh báo trạng thái pháp lý | chainStateHtml + API `/seal-status` |
| H2 | Đổi ví MetaMask không logout | `_bindWalletListeners` accountsChanged/chainChanged |
| M1 | Double-click seal | `isProcessing` + try/finally |
| M2/M3 | Route `/key`, `/status` thiếu auth | `requireAuth`/`requireViewer` |
| M4 | Gemini treo giữ request | timeout 10s `Promise.race` |

---

## PHẦN 5 — KỊCH BẢN DEMO ĐỀ XUẤT (5–7 phút)

Chuẩn bị trước: mở sẵn tab Lịch sử + Truy xuất; có sẵn 1 doc đã đóng dấu;
MetaMask kết nối Sepolia + đủ ít gas.

| # | Hành động | Nói gì |
|---|---|---|
| 1 | Mở `verify.html` (tab ẩn danh) → nhập docId/file đã đóng dấu → "KHỚP 100%" | "Verify công khai, không cần tài khoản — chỉ cần hash on-chain" |
| 2 | Upload 1 file mới (batch) → nhập khóa → ký 1 lần → "Khắc Chuỗi Thành Công" | "AES-256 → IPFS → Merkle → 1 chữ ký cho cả lô" |
| 3 | Tab Lịch sử → expand doc → nút **Thu hồi** → nhập lý do → tx | "Revoke ghi on-chain — hash vẫn tra được nhưng cờ vô hiệu" |
| 4 | Verify lại doc vừa thu hồi → "TÀI LIỆU ĐÃ BỊ THU HỒI" | "Cùng 1 hash nhưng trạng thái pháp lý khác — chain giữ cả 2" |
| 5 | (Nếu kịp) Upload multi-sig → Lịch sử → "Ký xác nhận" → "Nộp seal" | "EIP-712 multi-sig — đủ K chữ ký mới sealed, ai cũng gọi seal được" |

**Phương án B nếu mạng chậm/lỗi:** demo verify + giải thích code contract
+ mở Etherscan link tx đã có sẵn (mỗi docId trong UI link thẳng tới tx).

---

## PHẦN 6 — BỘ CÂU HỎI HỘI ĐỒNG & TRẢ LỜI MẪU

### 6.1. Bài toán & nghiệp vụ

**H: Tại sao chọn blockchain thay vì database thường?**
Đ: Database tập trung có single point of failure — admin/sửa DB là mất bằng
chứng. Ở đây hash + metadata ghi on-chain bất biến: kể cả admin hệ thống
không sửa được. MongoDB chỉ là lớp tiện ích off-chain; verify đọc trực tiếp
`eth_call`, không qua backend → mất DB vẫn verify đúng.

**H: Quy trình nghiệp vụ chính? Ngoại lệ?**
Đ: Upload → hash → AES → IPFS → Merkle → ký 1 lần → N doc/1 tx. Ngoại lệ đã
xử lý: trùng hash (pre-scan + bảng xung đột), multi-sig pending (chữ ký
off-chain → seal khi đủ ngưỡng), versioning (chống phân nhánh successor),
hết hạn (cờ pháp lý riêng, không phải giả mạo), thu hồi (cờ riêng).

**H: Áp dụng thật cho doanh nghiệp vướng gì?**
Đ: (trả lời thật) Gas cost mỗi lần ghi, phụ thuộc RPC public rate-limit,
user phải có ví crypto — cần ví nội bộ/CEX cho người dùng phổ thông,
IPFS cần pinning service trả phí để đảm bảo availability.

### 6.2. Kiến trúc & công nghệ

**H: Tại sao Express + MongoDB + vanilla JS mà không Next.js/Firebase?**
Đ: Đồ án cần kiểm soát trực tiếp từng lớp bảo mật (auth challenge, RBAC,
rate limit, mã hóa) — framework cao tầng che mất chỗ cần chứng minh.
Vanilla ES6 module đủ cho SPA 3 trang, tránh build step phức tạp.

**H: Thiết kế database thế nào? Collection liên kết ra sao?**
Đ: `batches` (lô upload: merkleRoot, txHash, files[]) → `files[]` nhúng
(docId, fileHash, ipfsCID, replacesDocId, expiresAt, signers/threshold).
`pendingsignatures` (docId+signer unique) → chữ ký chờ seal.
`wallets` (address unique: role, status, alias, storageUsed).
`apikeys` (hash key, webhookUrl, revoked). `devicesessions` (deviceId,
status pending/active). Liên kết chính: docId là khóa nối chain↔mongo.

**H: Bottleneck? Tăng tải đột ngột?**
Đ: Event scan chain là chỗ nặng nhất → chunk 45k block + cache localStorage
+ dedupe inflight request. Batch upload = 1 tx/N file giảm gas+thời gian ký.
Verify có limiter. Chưa load test thật — thừa nhận, hướng: The Graph
subgraph index event thay scan trực tiếp.

### 6.3. Chức năng & code

**H: Trace 1 tính năng từ UI xuống DB?**
Đ: Chọn luồng upload (mục 2.2) hoặc verify (mục 2.3) — chỉ ra file cụ thể:
`handleUpload`/`executeUploadCore` trong `assets/js/main.js`,
`web3Service.addDocumentsOnChain`, `server.js POST /api/upload` +
`/api/batches`, contract `addDocumentsV2`.

**H: Tự code hay dùng thư viện/AI?**
Đ: Tự code: contract ~400 dòng Solidity, backend ~2200 dòng, frontend
~4000 dòng main.js + web3Service + uiHandler. Thư viện: ethers.js (ký/tx),
CryptoJS (AES/SHA), MerkleTree.js, Pinata REST, Gemini API, Tailwind,
jsPDF, SweetAlert2. AI chỉ hỗ trợ viết nháp — logic lõi tự thiết kế.

**H: Lúc demo lỗi/dữ liệu không khớp thì sao?**
Đ: Phân biệt nguồn lỗi: (a) mạng/RPC → retry, check `eth_chainId`;
(b) Mongo lệch chain → chain là truth, reconcile qua `/api/audit/reconcile`;
(c) ví sai mạng → listener chainChanged cảnh báo; (d) IPFS chậm → 3 gateway
fallback + timeout. Luôn có docId dự phòng để verify trực tiếp.

### 6.4. Kiểm thử & triển khai

**H: Đã test những kịch bản nào?**
Đ: 130 unit + 68 API e2e + functional probe end-to-end (liệt kê bảng 4.2)
+ UI sweep tự động 10 tab × 2 theme × 2 viewport. Test trên chain thật
Sepolia, không mock kết quả.

**H: Quy trình deploy?**
Đ: Git → Render (auto-deploy từ `master`), env vars quản lý trên dashboard
Render, MongoDB Atlas, contract deploy 1 lần qua Hardhat → address ghi
`CONTRACT_ADDRESS` env + `assets/js/config.js`.

**H: Hạn chế hiện tại? Hướng mở rộng?**
Đ: Hạn chế: RPC public rate-limit, scan event chậm khi cache lạnh, phụ
thuộc Pinata/Gemini bên thứ 3, chữ ký pending lưu Mongo (mất DB = ký lại),
chưa load test. Mở rộng: The Graph subgraph, IPFS/Filecoin pinning,
ZK-proof privacy layer, permissioned chain (Hyperledger) cho enterprise,
mobile app.

### 6.5. Câu hỏi bẫy

**H: "Nếu admin độc hại?"**
Đ: Admin không sửa/xóa được on-chain — chỉ phân quyền + thu hồi. Muốn
assumize hash phải chiếm consensus chain. Đây chính là điểm bán hàng:
bất biến *kể cả với người quản trị*.

**H: "Tại sao docId string mà không bytes32?"**
Đ: docId là khóa tra cứu do server sinh (`<tên>.enc_<timestamp>`), lưu
`documents[docId]` mapping — tiện debug/đọc. Cái được bảo vệ là fileHash
(hex 64 ký tự) chứ không phải docId; docId chỉ là "số hồ sơ".

**H: "Gas cost? Ai trả?"**
Đ: Mỗi tx `addDocumentsV2`/`sealDocument`/`revokeDocument` tốn gas Sepolia
(faucet miễn phí trên testnet). UI có `getTxFeeEth` hiển thị phí thật.
Người upload trả gas — đúng mô hình "ai đóng dấu người đó trả".

**H: "Multi-sig chữ ký lưu Mongo — mất DB thì sao?"**
Đ: Chữ ký EIP-712 nằm off-chain cho tiện nộp — nếu mất, signer ký lại
được vì signature deterministic từ cùng metadata on-chain. Contract
`sealDocument` vẫn verify độc lập, không tin Mongo.

**H: "Verify có cần tin backend không?"**
Đ: Không — `getDocument` là `eth_call` đọc thẳng contract qua RPC public.
Backend chỉ hỗ trợ: đếm pendingCount, lineage, lookup theo tên/hash,
forensic AI. Trang `verify.html` chạy được kể cả backend chết (chain read
vẫn OK, chỉ mất phần diff IPFS/AI).

---

## PHẦN 7 — TỪ ĐIỂN THUẬT NGỮ NHANH

| Thuật ngữ | Giải thích 1 câu |
|---|---|
| Hash / SHA-256 | Hàm băm 1 chiều: file → chuỗi 64 hex, đổi 1 bit file = đổi hash |
| On-chain / off-chain | Dữ liệu ghi blockchain (bất biến) vs lưu server thường (sửa được) |
| IPFS / CID | Hệ lưu trữ phân tán; CID = địa chỉ nội dung theo hash |
| AES-256 | Mã hóa đối xứng 256-bit — file `.enc` trên IPFS là ciphertext |
| Merkle root | Cây băm gộp N hash → 1 root, chứng minh file thuộc lô |
| EIP-712 | Chuẩn ký typed-data có cấu trúc của Ethereum |
| personal_sign | Ký message tự do — dùng cho auth challenge |
| eth_call | Đọc contract không tốn gas, không ghi state |
| canUpload / onlyAdmin | Modifier contract tự chặn quyền trước khi chạy hàm |
| PENDING / sealed | Doc đa chữ ký chờ đủ K chữ ký vs đã đóng dấu pháp lý |
| successorOf | Con trỏ on-chain doc cũ → bản mới (chống phân nhánh) |
| JWT | Token đăng nhập chứa địa chỉ ví, hết hạn 24h |
| RBAC | Phân quyền theo vai trò: ADMIN/QUẢN LÝ/NHẬP LIỆU/NGƯỜI XEM |
| Homoglyph | Ký tự Unicode giống Latin nhưng khác code — detect trong forensic |
| Step-up auth | Ký lại challenge cho thao tác nhạy cảm (duyệt phiên, đổi email) |

---

## PHẦN 8 — CHECKLIST TRƯỚC GIỜ BẢO VỆ

- [ ] Render deploy `master` mới nhất (`ab5aa6e`), env đủ: `MONGO_URI` (Atlas),
      `RPC_URL`, `CONTRACT_ADDRESS`, `PINATA_API_KEY/SECRET`,
      `GEMINI_API_KEY`, `JWT_SECRET`, `PRIVATE_KEY` (nếu partner ký hộ)
- [ ] MetaMask: network Sepolia, ví deployer có ít ETH faucet
- [ ] Thu nhỏ/mở sẵn: tab verify.html + docId mẫu + file mẫu để verify nhanh
- [ ] Chuẩn bị link Etherscan của 1–2 tx đã có (backup nếu demo lỗi mạng)
- [ ] `npm test` chạy lại 1 lần trước giờ báo cáo: 130/130
- [ ] Thuộc bảng 4.2 (kết quả test) + bộ Q&A phần 6

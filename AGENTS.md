# Quy tắc dự án — Blockchain Data Integrity

## Deploy (BẮT BUỘC)

- **Mọi thay đổi code** (sửa/tạo file trong repo) → tự động `git commit` + `git push origin master` ngay, KHÔNG hỏi lại. Render auto-deploy từ master, static JS có hiệu lực ngay sau deploy (user cần Ctrl+F5 do cache).
- Chỉ commit file liên quan đến thay đổi code. KHÔNG commit file cá nhân của user (`_docx.txt`, `_nangcap.docx`, `_read_docx.ps1`, `DEFENSE_PREP.*`, `_md2docx.py`) và file test tạm (`_probe*.mjs`, `_dbg_*`, `_ui_shots/` — đã có trong `.gitignore`).

## Môi trường & test

- `npm test` — 130 unit/regression tests, phải PASS trước khi báo xong.
- Frontend là vanilla JS trong `assets/js/` — verify syntax bằng `node --check`.
- KHÔNG đụng MongoDB Atlas production khi test — chỉ dùng mongo local (`bdi_*`).
- Contract Sepolia: `0x86F521B177Fc701F2ec3cdE274759C376c92522F`, RPC `https://ethereum-sepolia-rpc.publicnode.com`.
- Doc test trên chain (`smoke_*`, `h1_*`, `_pf_*`) là bình thường — Sepolia là testnet public, không cần xóa.

## Kiến trúc nhanh

- Contract `contracts/DataIntegrity.sol` (v2): RBAC on-chain, versioning, multi-sig EIP-712, expiry, revoke.
- Backend `server.js` (Express): auth challenge-response ví, upload/AES/IPFS, verify + Gemini forensic, partner API.
- Frontend `assets/js/`: main.js (flows), web3Service.js (contract calls — dùng `_sendTxAndWait` cho tx on-chain), uiHandler.js.
- Tiến trình UI: mọi tx on-chain phải qua `_sendTxAndWait` với callback `onBroadcast`/`onMining` để progress bar phản ánh hoạt động thật (poll block 2s), không dùng mốc % cố định cho đoạn chờ.

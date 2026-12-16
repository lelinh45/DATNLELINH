import { CONFIG } from './config.js?v=20261122';

export class Web3Service {
    constructor() {
        this.provider = null;
        this.signer = null;
        this.contract = null;
        this.currentAccount = null;
        this._readCache = null;
    }

    // Contract CHỈ ĐỌC gắn JsonRpcProvider — ưu tiên RPC tùy chỉnh trong tab
    // Cấu hình RPC (chỉ chấp nhận Sepolia; sai chain thì về CONFIG.RPC_URL).
    // Mọi call view/event-scan đi qua đây; tx + chữ ký vẫn bắt buộc qua ví.
    _readContract() {
        if (this._readCache) return this._readCache;
        let url = CONFIG.RPC_URL;
        try {
            const custom = localStorage.getItem('custom_rpc_url');
            const rawCid = localStorage.getItem('custom_chain_id');
            const cid = rawCid ? parseInt(rawCid, 10) : 11155111;
            if (custom && /^https?:\/\//.test(custom) && cid === 11155111) url = custom;
        } catch {}
        const rp = new ethers.JsonRpcProvider(url, 11155111, { staticNetwork: true });
        this._readCache = {
            provider: rp,
            contract: new ethers.Contract(CONFIG.CONTRACT_ADDRESS, CONFIG.CONTRACT_ABI, rp)
        };
        return this._readCache;
    }

    // Accessor public cho main.js — mọi truy vấn chỉ-đọc nên đi qua đây
    // (tôn trọng RPC tùy chỉnh), KHÔNG dùng this.contract (đó là contract
    // gắn signer của ví, dành riêng cho giao dịch ghi).
    get readContract() { return this._readContract().contract; }
    get readProvider() { return this._readContract().provider; }

    async hashFile(file) {
        const arrayBuffer = await file.arrayBuffer();
        const hashBuffer = await crypto.subtle.digest('SHA-256', arrayBuffer);
        const hashArray = Array.from(new Uint8Array(hashBuffer));
        return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
    }

    // Fuzzy hash theo đoạn nội dung (kiểu CTPH/ssdeep): chia file thành các
    // đoạn tại ranh giới do NỘI DUNG quyết định (rolling checksum đạt
    // trigger), nên chèn/sửa một đoạn giữa file không làm lệch các đoạn
    // phía sau — bắt được "file sửa nhẹ/đổi tên" mà hash toàn cục bỏ sót.
    async computeChunkHashes(file) {
        const buf = new Uint8Array(await file.arrayBuffer());
        const WINDOW = 64, MIN = 4096, MAX = 1 << 18, TRIG = 16383; // mục tiêu ~16KB/đoạn
        const toHex = d => Array.from(new Uint8Array(d)).map(b => b.toString(16).padStart(2, '0')).join('');
        // File nhỏ hơn MIN: rolling CTPH không bao giờ cắt được → luôn ra đúng
        // 1 chunk = hash toàn file, "sửa nhẹ" mất sạch độ tương đồng. Chia cố
        // định 64B/đoạn để similarity còn ý nghĩa. Phải khớp computeChunkHashesBuffer.
        if (buf.length < MIN) {
            const small = [];
            for (let s = 0; s < buf.length; s += 64) {
                small.push(toHex(await crypto.subtle.digest('SHA-256', buf.slice(s, s + 64))));
            }
            if (small.length === 0) small.push(toHex(await crypto.subtle.digest('SHA-256', buf)));
            return small;
        }
        const hashes = [];
        let rolling = 0, start = 0;
        for (let i = 0; i < buf.length; i++) {
            rolling += buf[i] - (i >= WINDOW ? buf[i - WINDOW] : 0);
            const len = i - start + 1;
            if (len >= MAX || (len >= MIN && (rolling & TRIG) === TRIG)) {
                hashes.push(toHex(await crypto.subtle.digest('SHA-256', buf.slice(start, i + 1))));
                start = i + 1;
            }
        }
        if (start < buf.length || hashes.length === 0) {
            hashes.push(toHex(await crypto.subtle.digest('SHA-256', buf.slice(start))));
        }
        return hashes;
    }

    // Nhiều ví extension cài chung sẽ đấu nhau quyền window.ethereum —
    // ưu tiên provider MetaMask thật (isMetaMask) thay vì cái đầu tiên/lạ
    pickInjectedProvider() {
        const eth = window.ethereum;
        if (!eth) return null;
        if (Array.isArray(eth.providers) && eth.providers.length) {
            return eth.providers.find(p => p.isMetaMask) || eth.providers[0];
        }
        if (eth.providerMap instanceof Map && eth.providerMap.size) {
            return eth.providerMap.get('MetaMask') || [...eth.providerMap.values()][0];
        }
        return eth;
    }

    // Một số trình duyệt/extension inject window.ethereum trễ hoặc không inject
    // (site access "on click", vừa bật extension...). Thử EIP-6963 announce và
    // poll ngắn trước khi kết luận "chưa cài ví" — tránh báo lỗi giả.
    async getInjectedProvider(timeoutMs = 2500) {
        const found = this.pickInjectedProvider();
        if (found) return found;
        return await new Promise(resolve => {
            const announced = [];
            const onAnnounce = (e) => { if (e && e.detail && e.detail.provider) announced.push(e.detail.provider); };
            try {
                window.addEventListener('eip6963:announceProvider', onAnnounce);
                window.dispatchEvent(new Event('eip6963:requestProvider'));
            } catch {}
            const t0 = Date.now();
            const tick = setInterval(() => {
                const again = this.pickInjectedProvider();
                if (again || announced.length || Date.now() - t0 > timeoutMs) {
                    clearInterval(tick);
                    window.removeEventListener('eip6963:announceProvider', onAnnounce);
                    resolve(again || announced.find(p => p.isMetaMask) || announced[0] || null);
                }
            }, 150);
        });
    }

    async connectWallet() {
        const injected = await this.getInjectedProvider();
        if (!injected) throw new Error("Không tìm thấy ví MetaMask. Nếu đã cài tiện ích, hãy tải lại trang (F5) và kiểm tra MetaMask được phép truy cập trang này.");
        try {
            await injected.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: CONFIG.HARDHAT_CHAIN_ID }] });
        } catch (switchError) {
            if (switchError.code === 4902) {
                await injected.request({
                    method: 'wallet_addEthereumChain',
                    params: [{ chainId: CONFIG.HARDHAT_CHAIN_ID, chainName: CONFIG.HARDHAT_CHAIN_NAME, rpcUrls: [CONFIG.RPC_URL], nativeCurrency: CONFIG.CURRENCY }],
                });
            }
        }
        // Hệ thống chỉ chạy trên Sepolia — user từ chối chuyển mạng hoặc ví không
        // hỗ trợ switch thì dừng luôn, báo rõ thay vì lỗi lạ ở bước sau
        const currentChain = await injected.request({ method: 'eth_chainId' });
        if (String(currentChain).toLowerCase() !== String(CONFIG.HARDHAT_CHAIN_ID).toLowerCase()) {
            throw new Error(`Sai mạng Blockchain. Vui lòng chuyển ví sang mạng ${CONFIG.HARDHAT_CHAIN_NAME} (Sepolia) rồi đăng nhập lại.`);
        }
        this.provider = new ethers.BrowserProvider(injected);
        await this.provider.send("eth_requestAccounts", []);
        this.signer = await this.provider.getSigner();
        this.currentAccount = await this.signer.getAddress();
        this.contract = new ethers.Contract(CONFIG.CONTRACT_ADDRESS, CONFIG.CONTRACT_ABI, this.signer);
        const adminAddress = await this.contract.owner();
        const isAdmin = this.currentAccount.toLowerCase() === adminAddress.toLowerCase();
        this._bindWalletListeners(injected);
        return { account: this.currentAccount, isAdmin };
    }

    // Lắng nghe MetaMask — gắn đúng 1 lần dù connectWallet được gọi nhiều lần.
    // Đổi ví/ngắt kết nối → xóa JWT rồi reload để buộc đăng nhập lại bằng ví
    // mới (JWT gắn địa chỉ ví — ví mới tuyệt đối không được dùng token ví cũ).
    // Đổi mạng → reload khi về đúng Sepolia; sai mạng thì cảnh báo rõ.
    _bindWalletListeners(injected) {
        if (this._listenersBound || !injected || typeof injected.on !== 'function') return;
        this._listenersBound = true;
        injected.on('accountsChanged', async (accounts) => {
            const next = accounts && accounts[0] ? String(accounts[0]).toLowerCase() : '';
            const cur = String(this.currentAccount || '').toLowerCase();
            if (next === cur) return;
            try { const { ApiService } = await import('./apiService.js'); ApiService.logout(); } catch (e) {}
            window.location.reload();
        });
        injected.on('chainChanged', (chainId) => {
            const want = String(CONFIG.HARDHAT_CHAIN_ID).toLowerCase();
            if (String(chainId).toLowerCase() === want) { window.location.reload(); return; }
            try {
                if (window.Swal) Swal.fire({ toast: true, position: 'top-end', icon: 'warning', title: `Ví đang ở mạng khác — hệ thống chỉ chạy trên ${CONFIG.HARDHAT_CHAIN_NAME}`, timer: 6000, showConfirmButton: false, background: 'var(--panel)', color: 'var(--ink)' });
            } catch (e) {}
        });
    }

    // ==========================================
    // CƠ CHẾ PHÂN TRANG & CACHE BLOCK (TỐI ƯU RPC)
    // ==========================================
    async getEventsInChunks(filter, cacheKeyName, onProgress) {
        // Dedupe: dashboard + sổ cái có thể gọi cùng cacheKey đồng thời —
        // dùng chung 1 lần quét thay vì bắn đôi request làm dính rate limit.
        const scopedKey = `bdi_cache_v2_${CONFIG.CONTRACT_ADDRESS}_${cacheKeyName}`;
        if (!this._scanInflight) this._scanInflight = {};
        if (this._scanInflight[scopedKey]) return this._scanInflight[scopedKey];
        const p = this._scanEventsInChunks(filter, cacheKeyName, onProgress)
            .finally(() => { delete this._scanInflight[scopedKey]; });
        this._scanInflight[scopedKey] = p;
        return p;
    }

    async _scanEventsInChunks(filter, cacheKeyName, onProgress) {
        const read = this._readContract();
        const latestBlock = await read.provider.getBlockNumber();
        // Chunk lớn mặc định (45k < giới hạn 50k của RPC phổ biến) — cold scan
        // origin mới chỉ còn ~11 request thay vì ~50. RPC nào từ chối range
        // lớn (MetaMask/Infura cap thấp hơn) tự động tụt về 9.000 bên dưới.
        let CHUNK_SIZE = 45000;
        const MIN_CHUNK = 9000;
        // Cache gắn theo địa chỉ contract — deploy contract mới thì sự kiện của
        // contract cũ không bị trộn vào danh sách (tránh docId trùng lặp ảo)
        const scopedKey = `bdi_cache_v2_${CONFIG.CONTRACT_ADDRESS}_${cacheKeyName}`;

        const START_BLOCK = CONFIG.START_BLOCK || 0;
        let cacheData = JSON.parse(localStorage.getItem(scopedKey)) || { lastScanned: START_BLOCK, events: [] };
        let fromBlock = cacheData.lastScanned + 1;
        let newEvents = [];

        if (fromBlock <= latestBlock) {
            // Chỉ tăng lastScanned tới block cuối LIỀN KỀ quét thành công.
            // Trước đây chunk lỗi bị bỏ qua nhưng lastScanned vẫn nhảy tới
            // latest → hố sự kiện vĩnh viễn trong cache (tài liệu/thu hồi/
            // phân quyền "nhảy" sai so với chain cho tới khi xóa localStorage).
            let contiguousTo = fromBlock - 1;
            let from = fromBlock;
            while (from <= latestBlock) {
                let to = Math.min(from + CHUNK_SIZE - 1, latestBlock);
                // Retry chunk lỗi (rate limit/RPC chập chờn) trước khi dừng scan —
                // 1 chunk hỏng không nên khóa toàn bộ phần quét phía sau.
                // Lỗi do range quá lớn → tụt chunkSize về MIN_CHUNK rồi thử lại.
                let chunk = null;
                for (let attempt = 0; attempt < 3 && !chunk; attempt++) {
                    try {
                        chunk = await read.contract.queryFilter(filter, from, to);
                    } catch (error) {
                        const msg = String(error?.info?.error?.message || error?.message || error);
                        if (/range|limit|exceed|large|block range/i.test(msg) && CHUNK_SIZE > MIN_CHUNK) {
                            CHUNK_SIZE = MIN_CHUNK;
                            to = Math.min(from + CHUNK_SIZE - 1, latestBlock);
                        } else if (attempt === 2) {
                            console.warn(`Dừng quét tại block ${from}-${to} (sẽ quét lại lần sau):`, error);
                        } else {
                            await new Promise(r => setTimeout(r, 800 * (attempt + 1)));
                        }
                    }
                }
                if (!chunk) {
                    // Chunk to vẫn hỏng sau retry → có thể RPC cap range nhỏ
                    // hơn dự kiến (message không khớp regex) → tụt chunk rồi
                    // thử lại đúng block này thay vì bỏ cuộc cả scan.
                    if (CHUNK_SIZE > MIN_CHUNK) { CHUNK_SIZE = MIN_CHUNK; continue; }
                    break;
                }
                const mappedChunk = chunk.map(ev => ({
                    args: Array.from(ev.args).map(arg => typeof arg === 'bigint' ? arg.toString() : arg),
                    transactionHash: ev.transactionHash,
                    blockNumber: ev.blockNumber
                }));
                newEvents = newEvents.concat(mappedChunk);
                contiguousTo = to;
                if (onProgress) onProgress(to, latestBlock);
                from += CHUNK_SIZE;
            }
            cacheData.events = cacheData.events.concat(newEvents);
            cacheData.lastScanned = contiguousTo;
            localStorage.setItem(scopedKey, JSON.stringify(cacheData));
        }
        return cacheData.events;
    }

    // ĐỌC QUYỀN TRỰC TIẾP TỪ SMART CONTRACT
    // Trả null khi lỗi/không có contract — TUYỆT ĐỐI không trả role giả (1),
    // vì caller sẽ sync role đó xuống MongoDB và phá vỡ phân quyền.
    async getUserRole(address) {
        if (!this.contract) return null;
        try {
            const rc = this._readContract().contract;
            const adminAddress = await rc.owner();
            if (address.toLowerCase() === adminAddress.toLowerCase()) return 99;
            return await rc.userRoles(address);
        } catch (e) {
            console.warn('getUserRole lỗi (RPC/contract):', e.message || e);
            return null;
        }
    }

    // Gửi tx lên contract → báo broadcast → poll block thật trong lúc chờ mine.
    // Dùng chung cho mọi hàm ghi on-chain để UI có tiến trình thật.
    async _sendTxAndWait(sendFn, onBroadcast, onMining) {
        const tx = await sendFn();
        if (onBroadcast) onBroadcast(tx);
        if (onMining && this.provider && tx && tx.hash) {
            const t0 = Date.now();
            const timer = setInterval(() => {
                this.provider.getBlockNumber().then(bn => {
                    onMining({ hash: tx.hash, block: bn, elapsed: Math.round((Date.now() - t0) / 1000) });
                }).catch(() => {});
            }, 2000);
            try { await tx.wait(); } finally { clearInterval(timer); }
        } else {
            await tx.wait();
        }
        return tx.hash;
    }

    // Contract v2: addDocumentV2(documentId, fileHash, ipfsURI, previousDocId,
    // expiresAt, requiredSigners[], requiredThreshold). Doc thường: không
    // versioning, không hạn, không multi-sig → sealed ngay.
    async addDocumentV2OnChain(documentId, fileHash, ipfsURI, previousDocId = '', expiresAt = 0, requiredSigners = [], requiredThreshold = 0, onBroadcast, onMining) {
        if (!this.contract) throw new Error("Vui lòng kết nối ví trước!");
        const uri = String(ipfsURI || '');
        return this._sendTxAndWait(() => this.contract.addDocumentV2(
            documentId, fileHash, uri.startsWith('ipfs://') ? uri : `ipfs://${uri}`,
            previousDocId || '', Number(expiresAt) || 0,
            requiredSigners || [], Number(requiredThreshold) || 0
        ), onBroadcast, onMining);
    }

    async addDocumentOnChain(docId, fileHash, ipfsCID) {
        return this.addDocumentV2OnChain(docId, fileHash, `ipfs://${ipfsCID}`);
    }

    // Batch v2: addDocumentsV2(ids[], hashes[], uris[], prevIds[], expiresAts[])
    // — mọi doc sealed ngay (threshold=0), successorOf gán trong cùng tx.
    async addDocumentsOnChain(documentIds, fileHashes, ipfsURIs, previousDocIds = [], expiresAts = [], onBroadcast, onMining) {
        if (!this.contract) throw new Error("Vui lòng kết nối ví trước!");
        const n = documentIds.length;
        // Contract yêu cầu 5 mảng CÙNG độ dài — pad mảng versioning/hạn nếu caller bỏ trống
        const pad = (arr, fill) => (arr && arr.length === n) ? arr : new Array(n).fill(fill);
        return this._sendTxAndWait(() => this.contract.addDocumentsV2(
            documentIds, fileHashes, ipfsURIs,
            pad(previousDocIds, ''), pad(expiresAts, 0)
        ), onBroadcast, onMining);
    }

    // Đóng dấu đa chữ ký: 1 tx chứa toàn bộ chữ ký EIP-712 của các signer.
    async sealDocumentOnChain(docId, signatures, onBroadcast, onMining) {
        if (!this.contract) throw new Error("Vui lòng kết nối ví trước!");
        return this._sendTxAndWait(() => this.contract.sealDocument(docId, signatures), onBroadcast, onMining);
    }

    // Tra docId bản mới kế thừa doc này ("" = chưa có / không phải bản cũ)
    async getSuccessor(docId) {
        if (!this.contract) throw new Error("Vui lòng kết nối ví trước!");
        return await this._readContract().contract.getSuccessor(docId);
    }

    // Kiểm tra trước previousDocIds cho batch addDocumentsV2 — contract
    // _checkPreviousDoc revert TOÀN BỘ tx nếu 1 prevId sai (doc không tồn tại,
    // caller thiếu quyền versioning, hoặc prev đã có successor). Hàm này lọc
    // trước: trả mảng CÙNG ĐỘ DÀI input, phần tử hợp lệ giữ nguyên docId,
    // phần tử không hợp lệ → "" (KHÔNG bao giờ để lineage làm hỏng batch).
    // Quyền xấp xỉ contract: prev.uploader là ADMIN(3) → caller phải ADMIN;
    // ngược lại caller == prev.uploader HOẶC callerRole >= MANAGER(2).
    async validatePreviousDocIds(docIds) {
        const n = (docIds || []).length;
        const result = new Array(n).fill('');
        const items = (docIds || [])
            .map((id, i) => ({ i, id: String(id || '') }))
            .filter(x => x.id);
        if (!items.length || !this.contract) return result;

        const self = this;
        const myAddr = String(this.currentAccount || '').toLowerCase();
        // Role của caller đọc 1 lần — lỗi RPC → null → mọi prevId bị bỏ qua
        // (an toàn: gửi '' thay vì để cả batch revert vì thiếu quyền).
        let callerRole = null;
        try { callerRole = await this.getUserRole(this.currentAccount); } catch (e) {}

        let cursor = 0;
        const CONCURRENCY = 5; // cap số RPC song song
        async function worker() {
            while (cursor < items.length) {
                const { i, id } = items[cursor++];
                try {
                    const [doc, succ] = await Promise.all([
                        self.getDocumentV2(id),
                        self.getSuccessor(id)
                    ]);
                    if (!doc || !doc.uploader || !Number(doc.timestamp)) {
                        throw new Error('docId không tồn tại on-chain');
                    }
                    if (String(succ || '')) {
                        throw new Error('docId đã có bản mới (successor)');
                    }
                    if (callerRole == null) {
                        throw new Error('không đọc được role của ví caller');
                    }
                    const upRole = Number(await self._readContract().contract.userRoles(doc.uploader));
                    const callerIsUploader = String(doc.uploader).toLowerCase() === myAddr;
                    const allowed = upRole >= 3
                        ? Number(callerRole) >= 3
                        : (callerIsUploader || Number(callerRole) >= 2);
                    if (!allowed) {
                        throw new Error('ví hiện tại không có quyền versioning doc này');
                    }
                    result[i] = id;
                } catch (e) {
                    console.warn(`[versioning] Bỏ qua previousDocId "${id}": ${e.message || e}`);
                }
            }
        }
        await Promise.all(Array.from(
            { length: Math.min(CONCURRENCY, items.length) },
            () => worker()
        ));
        return result;
    }

    // Ký EIP-712 DocumentSeal — khớp 100% recipe trong contract:
    // domain {name:'DataIntegrity', version:'2', chainId, verifyingContract}
    // docHash = keccak256(abi.encode(documentId, fileHash, ipfsURI, expiresAt, previousDocId))
    // expiresAt/previousDocId PHẢI lấy từ giá trị doc đang lưu on-chain
    // (dùng getDocumentV2) — sai 1 field là chữ ký vô hiệu.
    async signDocumentSeal(documentId, fileHash, ipfsURI, expiresAt, previousDocId) {
        if (!this.signer) throw new Error("Vui lòng kết nối ví trước!");
        const network = await this.signer.provider.getNetwork();
        const docHash = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
            ['string', 'string', 'string', 'uint256', 'string'],
            [documentId, fileHash, ipfsURI, BigInt(expiresAt || 0), previousDocId || '']
        ));
        const domain = {
            name: 'DataIntegrity',
            version: '2',
            chainId: network.chainId,
            verifyingContract: CONFIG.CONTRACT_ADDRESS
        };
        const types = {
            DocumentSeal: [
                { name: 'docHash', type: 'bytes32' },
                { name: 'documentId', type: 'string' },
                { name: 'fileHash', type: 'string' },
                { name: 'ipfsURI', type: 'string' },
                { name: 'expiresAt', type: 'uint256' },
                { name: 'previousDocId', type: 'string' }
            ]
        };
        return await this.signer.signTypedData(domain, types, {
            docHash, documentId, fileHash, ipfsURI,
            expiresAt: BigInt(expiresAt || 0), previousDocId: previousDocId || ''
        });
    }

    // getDocument 11 fields → object đặt tên dễ đọc (giữ nguyên tuple qua getDocumentFromChain)
    async getDocumentV2(docId) {
        const d = await this.getDocumentFromChain(docId);
        return {
            fileHash: String(d[0] || ''),
            ipfsURI: String(d[1] || ''),
            timestamp: Number(d[2] || 0),
            uploader: String(d[3] || ''),
            isRevoked: !!d[4],
            revocationReason: String(d[5] || ''),
            previousDocId: String(d[6] || ''),
            expiresAt: d[7] != null ? d[7].toString() : '0',
            requiredSigners: Array.isArray(d[8]) ? d[8].map(String) : [],
            requiredThreshold: Number(d[9] || 0),
            sealed: !!d[10]
        };
    }

    async addMerkleBatch(batchId, merkleRoot, ipfsURI, onBroadcast, onMining) {
        if (!this.contract) throw new Error("Chưa kết nối Smart Contract");
        return this._sendTxAndWait(() => this.contract.addMerkleBatch(batchId, merkleRoot, ipfsURI), onBroadcast, onMining);
    }

    async getDocumentFromChain(docId) {
        if (!this.contract) throw new Error("Vui lòng kết nối ví trước!");
        return await this._readContract().contract.getDocument(docId);
    }

    // Phí gas thật của 1 giao dịch (ETH) — cache vĩnh viễn vì fee không đổi
    async getTxFeeEth(txHash) {
        if (!this.provider || !txHash) return null;
        try {
            const cacheKey = `bdi_txfee_${txHash}`;
            const cached = localStorage.getItem(cacheKey);
            if (cached) return cached;
            const receipt = await this.provider.getTransactionReceipt(txHash);
            if (!receipt) return null;
            const feeWei = receipt.gasUsed * (receipt.gasPrice ?? receipt.effectiveGasPrice ?? 0n);
            const eth = Number(ethers.formatEther(feeWei)).toFixed(6);
            localStorage.setItem(cacheKey, eth);
            return eth;
        } catch (e) { return null; }
    }

    async assignRole(address, roleLevel, onBroadcast, onMining) {
        if (!this.contract) throw new Error("Vui lòng kết nối ví trước!");
        return this._sendTxAndWait(() => this.contract.assignRole(address, roleLevel), onBroadcast, onMining);
    }

    async queryHistory(onProgress) {
        if (!this.contract) throw new Error("Vui lòng kết nối ví trước!");
        return await this.getEventsInChunks(this._readContract().contract.filters.DocumentAddedV2(), 'added_events', onProgress);
    }

    async queryRevokedHistory(onProgress) {
        if (!this.contract) throw new Error("Vui lòng kết nối ví trước!");
        return await this.getEventsInChunks(this._readContract().contract.filters.DocumentRevoked(), 'revoked_events', onProgress);
    }

    async revokeDocument(docId, reason, onBroadcast, onMining) {
        if (!this.contract) throw new Error("Vui lòng kết nối ví trước!");
        return this._sendTxAndWait(() => this.contract.revokeDocument(docId, reason), onBroadcast, onMining);
    }

    async getLiveMetrics() {
        if (!this.provider) return { docCount: 0, issuerCount: 1, latency: 0 };
        const read = this._readContract();
        const startTime = performance.now();
        await read.provider.getBlockNumber();
        const latency = Math.round(performance.now() - startTime);

        let activeDocCount = 0;
        let issuerCount = 1;
        if (this.contract) {
            try {
                const rc = read.contract;
                const docEvents = await this.getEventsInChunks(rc.filters.DocumentAddedV2(), 'added_events');
                for (let ev of docEvents) {
                    const docData = await rc.getDocument(ev.args[0]);
                    if (!docData[4]) activeDocCount++;
                }
                const roleEvents = await this.getEventsInChunks(rc.filters.RoleAssigned(), 'role_events');
                // Đếm ví đang được ủy quyền upload (rank ≥ 1) theo event MỚI NHẤT
                // mỗi ví — ví bị tước (event cuối = 0) không đếm, không đếm trùng
                const latestRole = {};
                for (const ev of roleEvents) latestRole[ev.args[1].toLowerCase()] = Number(ev.args[2]);
                issuerCount = Object.values(latestRole).filter(r => r >= 1).length + 1; // +1 cho owner (constructor gán sẵn, không emit event)
            } catch (err) {}
        }
        return { docCount: activeDocCount, issuerCount, latency };
    }
}
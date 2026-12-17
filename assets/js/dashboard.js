import { esc } from './sanitize.js?v=20261122';
import { CONFIG } from './config.js?v=20261122';

// =====================================================================
// DASHBOARD TỔNG QUAN — module riêng, không tạo Web3Service thứ hai.
// main.js inject { web3, api, computeMetrics, isAdmin, account, rank }.
// Mọi chuỗi động qua esc(); click qua data-act (delegated, scoped #tab-dashboard).
// =====================================================================

const THROTTLE_MS = 30000;
const POOL = 6;
const CHART_DAYS = 30;
const FEED_TOP = 8;
const TS_CACHE_KEY = 'bdi_docts_ts_v1_' + CONFIG.CONTRACT_ADDRESS;

let _ctx = null;
let _lastRefresh = 0;
let _inflight = null;
let _listenerBound = false;

// Dữ liệu theo nguồn — tách bạch on-chain / MongoDB, không cộng trùng
let _metrics = null;       // computeMetrics() merged {docCount, issuerCount, latency}
let _added = [];           // DocumentAdded events
let _revoked = [];         // DocumentRevoked events
let _batches = [];         // MongoDB batches
let _partnerDocs = {};     // docId -> orgName
let _admin = { pending: null, sessions: null, keys: null, sigAnalysis: null };
let _errors = {};          // src -> true
let _blockTs = {};         // blockNumber -> unix ts (session)
let _docTs = null;         // docId -> unix ts (persist localStorage)
let _dayActors = null;     // [dayIndex] -> { addr -> {count, docIds[]} } — ai up ngày nào
let _dayUnknown = null;    // [dayIndex] -> {count, docIds[]} — event thiếu uploader (v1/cũ)
// Cửa sổ biểu đồ trượt 30 ngày: _winEnd = ngày cuối, _winFocus = cột highlight
// sau khi chọn từ lịch, _dayBounds = {min,max} ngày có data sớm nhất/muộn nhất.
let _winEnd = null;
let _winFocus = -1;
let _dayBounds = null;
let _edgeEnd = null; // maxEnd của lần render trước — biết user có đang ở "mép mới nhất" không

const $ = (id) => document.getElementById(id);
function dbg(msg) { window.__dashDebug = msg; }
const shortAddr = (a) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : '—');
const shortId = (s) => (s && s.length > 14 ? `${s.slice(0, 8)}…${s.slice(-4)}` : (s || '—'));

function loadTsCache() {
    if (_docTs) return _docTs;
    try { _docTs = JSON.parse(localStorage.getItem(TS_CACHE_KEY) || '{}') || {}; }
    catch { _docTs = {}; }
    return _docTs;
}
function saveTsCache() {
    try {
        const keys = Object.keys(_docTs);
        if (keys.length > 3000) { // giới hạn kích thước cache
            for (const k of keys.slice(0, keys.length - 3000)) delete _docTs[k];
        }
        localStorage.setItem(TS_CACHE_KEY, JSON.stringify(_docTs));
    } catch {}
}

// Pool concurrency 5-8 req/đợt — ở đây 6
async function pool(items, fn) {
    const out = new Array(items.length);
    for (let i = 0; i < items.length; i += POOL) {
        await Promise.all(items.slice(i, i + POOL).map((it, j) => fn(it).then(r => { out[i + j] = r; }).catch(() => { out[i + j] = null; })));
    }
    return out;
}

async function resolveBlockTs(blockNumbers) {
    const need = [...new Set(blockNumbers.filter(b => b != null && _blockTs[b] === undefined))];
    if (!need.length || !_ctx?.web3?.provider) return;
    await pool(need, async (b) => {
        try {
            const blk = await _ctx.web3.provider.getBlock(Number(b));
            _blockTs[b] = blk ? Number(blk.timestamp) : null;
        } catch { _blockTs[b] = null; }
    });
}

// Timestamp của event: ưu tiên block timestamp (getDocument[2] trả cùng giá trị
// vì doc được ghi trong block đó); fallback getDocument cho event lẻ
async function eventTs(ev) {
    const b = ev.blockNumber != null ? Number(ev.blockNumber) : null;
    if (b != null) {
        if (_blockTs[b] === undefined) await resolveBlockTs([b]);
        if (_blockTs[b]) return _blockTs[b];
    }
    const docId = ev.args?.[0];
    if (docId && _docTs?.[docId]) return _docTs[docId];
    try {
        const d = await _ctx.web3.contract.getDocument(docId);
        const ts = Number(d?.[2] || 0) || null;
        if (ts && docId) { loadTsCache()[docId] = ts; saveTsCache(); }
        return ts;
    } catch { return null; }
}

// ---------------- NGUỒN DỮ LIỆU (độc lập, lỗi cục bộ) ----------------

async function loadChain() {
    const { web3, computeMetrics } = _ctx;
    const [metrics, added, revoked] = await Promise.all([
        computeMetrics(),
        web3.queryHistory(),
        web3.queryRevokedHistory(),
    ]);
    _metrics = metrics || null;
    _added = added || [];
    _revoked = revoked || [];
    // Bounds ngày data phải tính lại mỗi lần load — upload mới làm maxEnd
    // tiến, cache cũ sẽ khóa cửa sổ biểu đồ ở ngày cũ mãi mãi
    _dayBounds = null;
    // Block gần nhất cho system panel — 1 call nhẹ
    try { _latestBlock = await web3.provider.getBlockNumber(); } catch {}
    _errors.chain = false;
}
let _latestBlock = null;

async function loadDb() {
    const [batches, partnerDocs] = await Promise.all([
        _ctx.api.getBatchesFromDatabase(),
        _ctx.api.getPartnerDocs(),
    ]);
    _batches = Array.isArray(batches) ? batches : [];
    _partnerDocs = partnerDocs && typeof partnerDocs === 'object' ? partnerDocs : {};
    _errors.db = false;
}

async function loadAdmin() {
    // Chỉ gọi khi ADMIN — User/Viewer không bắn request gây 403
    const [pending, sessions, keys, sigAnalysis] = await Promise.allSettled([
        _ctx.api.getPendingWallets(),
        _ctx.api.getSessions(),
        _ctx.api.listApiKeys(),
        _ctx.api.getSignatureAnalysis ? _ctx.api.getSignatureAnalysis() : Promise.resolve(null),
    ]);
    _admin = {
        pending: pending.status === 'fulfilled' ? pending.value : null,
        sessions: sessions.status === 'fulfilled' ? (sessions.value?.sessions || []) : null,
        keys: keys.status === 'fulfilled' ? keys.value : null,
        sigAnalysis: sigAnalysis.status === 'fulfilled' ? sigAnalysis.value : null,
    };
    _errors.admin = (_admin.pending === null && _admin.sessions === null && _admin.keys === null && _admin.sigAnalysis === null);
}

// Timeout mỗi nguồn — fetch của apiService không có AbortSignal, 1 request
// treo (backend sập/network suspended) sẽ khóa allSettled → dashboard trắng
const SRC_TIMEOUT_MS = 20000;
function withTimeout(promise, ms) {
    return Promise.race([
        promise,
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms)),
    ]);
}

async function loadSource(src, timeoutMs) {
    dbg(`load ${src}…`);
    try {
        const job = src === 'chain' ? loadChain() : src === 'db' ? loadDb() : loadAdmin();
        await (timeoutMs ? withTimeout(job, timeoutMs) : job);
        dbg(`${src} OK`);
    } catch (e) {
        _errors[src] = true;
        dbg(`${src} LỖI: ${e?.message || e}`);
    }
    renderAll();
}

// ---------------- RENDER ----------------

function kpiCard(id, value, label, sub, extraClass = '') {
    const el = $(id);
    if (!el) return;
    el.innerHTML = `
        <div class="stat-value">${esc(value)}</div>
        <div class="stat-label">${esc(label)}</div>
        <div class="stat-sub">${esc(sub)}</div>`;
    if (extraClass) el.classList.add(...extraClass.split(' '));
}

function errStrip(src, label) {
    return `<div class="flex items-center justify-between gap-2 bg-err-soft border border-err text-err text-xs rounded-md px-3 py-2">
        <span><i class="fa-solid fa-triangle-exclamation mr-1"></i>${esc(label)}</span>
        <button type="button" data-act="dash-retry" data-src="${esc(src)}" class="font-bold underline hover:no-underline">Thử lại</button>
    </div>`;
}

function renderKpis() {
    if (_errors.chain) {
        const row = $('dash-kpi-row');
        if (row) row.innerHTML = `<div class="col-span-full">${errStrip('chain', 'Không tải được số liệu on-chain')}</div>`;
        return;
    }
    const m = _metrics || {};
    kpiCard('dash-kpi-active', m.docCount ?? '—', 'Tài liệu hiệu lực', 'File chưa thu hồi');
    kpiCard('dash-kpi-stamped', _added.length, 'Đã đóng dấu', 'Tổng lần ghi on-chain');
    kpiCard('dash-kpi-revoked', _revoked.length, 'Đã thu hồi', 'Tổng lần thu hồi');
    kpiCard('dash-kpi-wallets', m.issuerCount != null ? Math.max(0, m.issuerCount - 1) : '—', 'Ví được cấp quyền', 'Vai trò ≥ NHẬP LIỆU');
}

function renderAdminRow() {
    const row = $('dash-admin-row');
    if (!row) return;
    if (!_ctx?.isAdmin) { row.classList.add('hidden'); return; }
    row.classList.remove('hidden');
    if (_errors.admin) {
        row.innerHTML = `<div class="md:col-span-3">${errStrip('admin', 'Không tải được thống kê quản trị')}</div>`;
        return;
    }
    const pending = _admin.pending;
    const keys = _admin.keys;
    const sig = _admin.sigAnalysis;
    const sigAnomalies = sig && sig.stats ? sig.stats.anomalies : null;
    const activeKeys = Array.isArray(keys) ? keys.filter(k => !k.revoked) : null;
    // Ví hoạt động: địa chỉ distinct xuất hiện trong event đóng dấu/thu hồi on-chain
    const actors = new Set();
    if (!_errors.chain) {
        // DocumentAddedV2: uploader ở args[7] (args[3] giờ là previousDocId)
        for (const ev of _added) { const a = ev.args?.[7]; if (a) actors.add(String(a).toLowerCase()); }
        for (const ev of _revoked) { const a = ev.args?.[1]; if (a) actors.add(String(a).toLowerCase()); }
    }
    const cell = (v, l, s, onclick = '') => `<div class="stat${onclick ? ' clickable' : ''}"${onclick ? ` onclick="${onclick}"` : ''}><div class="stat-value">${esc(v)}</div><div class="stat-label">${esc(l)}</div><div class="stat-sub">${esc(s)}</div></div>`;
    row.innerHTML =
        cell(pending === null ? '—' : pending.length, 'Ví chờ duyệt', 'Chờ admin duyệt', `switchUI('tab-roles', document.getElementById('nav-roles'))`) +
        cell(_errors.chain ? '—' : actors.size, 'Ví hoạt động', 'Địa chỉ distinct trong event', `switchUI('tab-history', document.getElementById('nav-history'))`) +
        cell(activeKeys === null ? '—' : activeKeys.length, 'API key active', 'Chưa thu hồi', `switchUI('tab-apikeys', document.getElementById('nav-apikeys'))`) +
        cell(sigAnomalies === null ? '—' : sigAnomalies, 'Chữ ký bất thường', 'Đa chữ ký pending', `window.scrollToSigPanel && window.scrollToSigPanel()`);
}

function relTime(ts) {
    if (!ts) return '';
    const d = Date.now() / 1000 - ts;
    if (d < 60) return 'vừa xong';
    if (d < 3600) return `${Math.floor(d / 60)} phút trước`;
    if (d < 86400) return `${Math.floor(d / 3600)} giờ trước`;
    return `${Math.floor(d / 86400)} ngày trước`;
}

async function renderFeed() {
    const box = $('dash-feed');
    if (!box) return;
    if (_errors.chain) { box.innerHTML = errStrip('chain', 'Không tải được hoạt động on-chain'); return; }
    if (!_added.length && !_revoked.length) {
        box.innerHTML = `<div class="empty"><i class="fa-solid fa-inbox empty-icon"></i><div class="empty-text">Chưa có hoạt động</div><div class="empty-hint">Tài liệu đóng dấu sẽ hiện tại đây</div></div>`;
        return;
    }
    const merged = [
        ..._added.map(ev => ({ ev, kind: 'added' })),
        ..._revoked.map(ev => ({ ev, kind: 'revoked' })),
    ].sort((a, b) => (Number(b.ev.blockNumber) || 0) - (Number(a.ev.blockNumber) || 0) || (Number(b.ev.index) || 0) - (Number(a.ev.index) || 0))
     .slice(0, FEED_TOP);
    // Resolve timestamp chỉ cho top-8 (block đã cache phần lớn từ chart)
    const items = await Promise.all(merged.map(async ({ ev, kind }) => {
        const ts = await eventTs(ev);
        const docId = ev.args?.[0] || '';
        const actor = kind === 'added' ? (ev.args?.[7] || '') : (ev.args?.[1] || ''); // DocumentAddedV2: uploader=args[7]
        return { kind, docId, actor, ts, block: ev.blockNumber };
    }));
    const icon = (k) => k === 'added'
        ? '<i class="fa-solid fa-file-circle-check text-ok"></i>'
        : '<i class="fa-solid fa-file-circle-xmark text-err"></i>';
    const label = (k) => k === 'added' ? 'Đóng dấu' : 'Thu hồi';
    box.innerHTML = `<ul class="divide-y divide-line">${items.map(it => `
        <li class="flex items-center gap-3 py-2">
            <span class="w-8 h-8 rounded-md bg-sunken border border-line flex items-center justify-center shrink-0">${icon(it.kind)}</span>
            <div class="flex-1 min-w-0">
                <div class="text-sm text-ink font-medium truncate">${label(it.kind)} <span class="font-mono text-xs text-accent">${esc(shortId(it.docId))}</span></div>
                <div class="text-[11px] text-faint">${window.getWalletName ? window.getWalletName(it.actor) : esc(shortAddr(it.actor))} · block ${esc(String(it.block ?? '—'))}</div>
            </div>
            <span class="text-[11px] text-faint shrink-0">${esc(relTime(it.ts))}</span>
        </li>`).join('')}</ul>`;
}

const DAY_MS = 86400000;
const dayMid = (d) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; };
const fmtD = (d) => `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;

// Block ↔ timestamp: binary search trên provider.getBlock — ~log2(block)
// RPC mỗi bound, kết quả cache trong _blockTs cho các lần điều hướng sau.
async function blockAtTs(tsSec) {
    const latest = _latestBlock || await _ctx.web3.provider.getBlockNumber();
    let lo = 0, hi = latest, guard = 0;
    while (lo < hi && guard++ < 64) {
        const m = Math.floor((lo + hi) / 2);
        let t = _blockTs[m];
        if (t === undefined) {
            try { const b = await _ctx.web3.provider.getBlock(m); t = b ? Number(b.timestamp) : 0; }
            catch { t = 0; }
            _blockTs[m] = t;
        }
        if (t >= tsSec) hi = m; else lo = m + 1;
    }
    return lo;
}

// Ngày data sớm nhất/muộn nhất — suy từ block min/max của events
// (2 getBlock duy nhất, cache lại). Dùng làm biên cho nút ‹ › và date picker.
async function dataDayBounds() {
    if (_dayBounds) return _dayBounds;
    const blocks = _added.map(ev => Number(ev.blockNumber)).filter(b => b > 0);
    if (!blocks.length || !_ctx?.web3?.provider) return null;
    let mn = Infinity, mx = -Infinity;
    for (const b of blocks) { if (b < mn) mn = b; if (b > mx) mx = b; }
    await resolveBlockTs([mn, mx]);
    const tMin = _blockTs[mn], tMax = _blockTs[mx];
    if (!tMin || !tMax) return null;
    _dayBounds = { min: dayMid(new Date(tMin * 1000)), max: dayMid(new Date(tMax * 1000)) };
    return _dayBounds;
}

async function renderChart() {
    const box = $('dash-chart');
    if (!box) return;
    if (_errors.chain) { box.innerHTML = errStrip('chain', 'Không tải được dữ liệu biểu đồ'); return; }
    if (!_added.length) {
        box.innerHTML = `<div class="empty"><i class="fa-solid fa-chart-column empty-icon"></i><div class="empty-text">Chưa có dữ liệu đóng dấu</div><div class="empty-hint">Tài liệu mới đóng dấu sẽ xuất hiện trong 30 ngày gần nhất</div></div>`;
        return;
    }
    box.innerHTML = '<div class="text-xs text-faint py-6 text-center">Đang tải timestamp…</div>';

    // Cửa sổ 30 ngày TRƯỢT: mặc định kết thúc ở ngày up gần nhất (không phải
    // hôm nay nếu hôm nay chưa ai up). ‹ › dịch 15 ngày; lịch chọn ngày sẽ
    // căn giữa cửa sổ và highlight cột đó.
    const cache = loadTsCache();
    const bounds = await dataDayBounds();
    const todayMid = dayMid(new Date());
    const maxEnd = bounds ? bounds.max : todayMid;
    // Đang ở "mép mới nhất" (winEnd == maxEnd lần trước, hoặc chưa từng lùi
    // ngày) → bám theo data mới nhất. User đã lùi/lịch sang ngày cũ → giữ
    // nguyên vị trí, họ tự bấm › để quay lại.
    const atEdge = !_winEnd
        || (_edgeEnd != null && _winEnd.getTime() >= _edgeEnd.getTime())
        || _winEnd.getTime() === maxEnd.getTime();
    if (atEdge || _winEnd > maxEnd) _winEnd = maxEnd;
    _edgeEnd = maxEnd;
    const winEnd = _winEnd;
    const winStart = new Date(winEnd.getTime() - (CHART_DAYS - 1) * DAY_MS);
    const cutoff = Math.floor(winStart.getTime() / 1000);

    // Block range của cửa sổ → chỉ resolve event thuộc cửa sổ đang xem.
    // Ngày cũ vẫn đếm đúng ngay (không phụ thuộc 600 event gần nhất như cũ);
    // budget giới hạn getBlock mỗi render, phần còn lại cache dần qua refresh.
    const bHi = await blockAtTs(Math.floor(winEnd.getTime() / 1000) + 86400);
    const bLo = await blockAtTs(cutoff);
    const inWindow = _added
        .filter(ev => { const b = Number(ev.blockNumber) || 0; return b >= bLo && b <= bHi; })
        .sort((a, b) => (Number(b.blockNumber) || 0) - (Number(a.blockNumber) || 0));
    const RESOLVE_BUDGET = 1200;
    const needResolve = inWindow.filter(ev => !(ev.args?.[0] && cache[ev.args[0]])).slice(0, RESOLVE_BUDGET);
    // Gán ts từ cache trước
    const dayCount = new Array(CHART_DAYS).fill(0);
    const dayIndex = (ts) => {
        const d = dayMid(new Date(ts * 1000));
        return CHART_DAYS - 1 - Math.floor((winEnd - d) / DAY_MS);
    };
    const tsOf = (ev) => {
        const docId = ev.args?.[0];
        if (docId && cache[docId]) return cache[docId];
        const b = ev.blockNumber != null ? Number(ev.blockNumber) : null;
        return b != null ? _blockTs[b] : null;
    };
    // Gom uploader theo ngày NGAY trong vòng đếm — click cột xem "ai up" không tốn RPC thêm.
    // DocumentAddedV2: uploader = args[7] (xem renderFeed). Event cũ/thiếu
    // uploader vẫn phải vào _dayUnknown để tổng popup khớp số trên cột.
    _dayActors = new Array(CHART_DAYS).fill(null);
    _dayUnknown = new Array(CHART_DAYS).fill(null);
    // Fetch block timestamps cho event chưa cache (dedupe theo block)
    const missingBlocks = [...new Set(needResolve.map(ev => ev.blockNumber).filter(b => b != null && _blockTs[b] === undefined))];
    if (missingBlocks.length) await resolveBlockTs(missingBlocks);
    for (const ev of needResolve) {
        const docId = ev.args?.[0];
        const ts = tsOf(ev);
        if (docId && ts) cache[docId] = ts;
    }
    if (needResolve.length) saveTsCache();
    let max = 0, total = 0;
    for (const ev of _added) {
        const ts = tsOf(ev);
        if (!ts || ts < cutoff) continue;
        const i = dayIndex(ts);
        if (i >= 0 && i < CHART_DAYS) {
            dayCount[i]++; total++;
            const up = String(ev.args?.[7] || '').toLowerCase();
            const docId = ev.args?.[0];
            if (up) {
                const slot = (_dayActors[i] ||= {})[up] ||= { count: 0, docIds: [] };
                slot.count++;
                if (docId) slot.docIds.push(String(docId)); // không cap — popup cần full list để copy
            } else {
                const u = (_dayUnknown[i] ||= { count: 0, docIds: [] });
                u.count++;
                if (docId) u.docIds.push(String(docId));
            }
        }
    }
    for (const c of dayCount) if (c > max) max = c;
    // Biên nút ‹ › — tính trước để render toolbar disabled đúng
    const canPrev = bounds ? winStart.getTime() > bounds.min.getTime() : false;
    const canNext = winEnd.getTime() < maxEnd.getTime();
    if (!total) {
        box.innerHTML = `
            <div class="flex items-center justify-between gap-2 mb-1 flex-wrap">
                <span class="text-[11px] text-faint">0 tài liệu · ${fmtD(winStart)} – ${fmtD(winEnd)}</span>
                <div class="flex items-center gap-1.5">
                    <button type="button" data-act="dash-prev" ${canPrev ? '' : 'disabled'} class="w-7 h-7 rounded-md border border-line bg-panel text-muted hover:text-ink hover:border-line-strong transition disabled:opacity-40 disabled:cursor-not-allowed text-xs" title="Lùi 7 ngày"><i class="fa-solid fa-chevron-left text-[10px]"></i></button>
                    <button type="button" data-act="dash-cal" class="w-7 h-7 rounded-md border border-line bg-panel text-muted hover:text-accent hover:border-accent-line transition text-xs" title="Chọn ngày"><i class="fa-regular fa-calendar"></i></button>
                    <button type="button" data-act="dash-next" ${canNext ? '' : 'disabled'} class="w-7 h-7 rounded-md border border-line bg-panel text-muted hover:text-ink hover:border-line-strong transition disabled:opacity-40 disabled:cursor-not-allowed text-xs" title="Tiến 7 ngày"><i class="fa-solid fa-chevron-right text-[10px]"></i></button>
                </div>
            </div>
            <div class="empty"><i class="fa-solid fa-chart-column empty-icon"></i><div class="empty-text">Không có dữ liệu trong khoảng này</div><div class="empty-hint">Dùng ‹ › hoặc lịch để xem ngày khác</div></div>`;
        return;
    }
    // SVG bar chart — viewBox 600x150, cột accent bo đỉnh, <title> tooltip.
    // Mỗi cột ghi số tài liệu lên đỉnh + lưới ngang trục Y theo số nguyên
    // để đọc trực tiếp "ngày nào có bao nhiêu" mà không cần hover.
    const W = 600, H = 150, padB = 18, padT = 12, padL = 16;
    const plotH = H - padB - padT;
    const plotW = W - padL - 4;
    const slot = plotW / CHART_DAYS;
    const bw = Math.max(3, slot * 0.68);
    const yOf = (v) => padT + plotH - (v / max) * plotH;
    // Mốc trục Y: max nhỏ → mọi số nguyên; max lớn → ~5 mốc đều nhau
    let yticks;
    if (max <= 10) yticks = Array.from({ length: max + 1 }, (_, i) => i);
    else yticks = [...new Set([0, Math.ceil(max / 4), Math.ceil(max / 2), Math.ceil((3 * max) / 4), max])].sort((a, b) => a - b);
    let grid = '';
    for (const v of yticks) {
        const y = yOf(v);
        grid += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - 4}" y2="${y.toFixed(1)}" stroke="var(--line)" stroke-width="1"${v === 0 ? ' stroke-dasharray="none"' : ' stroke-dasharray="3 3" opacity="0.6"'}/>`;
        if (v > 0) grid += `<text x="${padL - 4}" y="${(y + 3).toFixed(1)}" font-size="8" fill="var(--faint)" text-anchor="end">${v}</text>`;
    }
    const focus = (_winFocus >= 0 && _winFocus < CHART_DAYS) ? _winFocus : -1;
    let bars = '';
    for (let i = 0; i < CHART_DAYS; i++) {
        const c = dayCount[i];
        if (!c) continue;
        const h = Math.max(2, (c / max) * plotH);
        const x = padL + i * slot + (slot - bw) / 2;
        const y = padT + plotH - h;
        const d = new Date(winEnd.getTime() - (CHART_DAYS - 1 - i) * DAY_MS);
        const lbl = `${d.getDate()}/${d.getMonth() + 1}`;
        // Ngày được chọn từ lịch: sáng hơn + viền accent + các cột khác mờ đi
        const dim = focus >= 0 && i !== focus ? ' opacity="0.45"' : '';
        const stroke = i === focus ? ' stroke="var(--accent-ink)" stroke-width="1.5"' : '';
        bars += `<rect class="bdi-bar" data-act="dash-day" data-i="${i}" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" rx="2" fill="var(--accent)"${dim}${stroke}><title>${c} tài liệu — ${lbl} · bấm xem ai upload</title></rect>` +
            `<text x="${(x + bw / 2).toFixed(1)}" y="${(y - 3).toFixed(1)}" font-size="8" font-weight="700" fill="var(--ink)" text-anchor="middle"${dim}>${c}</text>`;
    }
    // Lớp hit trong suốt phủ toàn bộ 30 ngày — bấm được cả ô không có cột.
    // Render TRƯỚC bars để cột vẫn nhận hover/<title> của riêng nó.
    // Ngày focus được tô nền accent-soft nhạt để thấy rõ kể cả khi không có cột.
    let dayHits = '';
    for (let i = 0; i < CHART_DAYS; i++) {
        const hx = padL + i * slot;
        const hd = new Date(winEnd.getTime() - (CHART_DAYS - 1 - i) * DAY_MS);
        const isF = i === focus;
        dayHits += `<rect class="bdi-dayhit" data-act="dash-day" data-i="${i}" x="${hx.toFixed(1)}" y="${padT}" width="${slot.toFixed(1)}" height="${plotH}" fill="${isF ? 'var(--accent-soft)' : 'transparent'}" opacity="${isF ? '0.55' : '1'}"><title>${fmtD(hd)} — bấm xem chi tiết</title></rect>`;
    }
    // Nhãn trục X: MỖI cột 1 ngày — số ngày in ngay dưới từng cột + vạch
    // mốc ở đáy. Ngày đầu tháng tô accent đậm. Trước chỉ ~7 nhãn/30 cột
    // nên bar trông "lơ lửng" không quy được về ngày → nhìn như lệch cột.
    let labels = '';
    let prevMonth = -1;
    for (let i = 0; i < CHART_DAYS; i++) {
        const d = new Date(winEnd.getTime() - (CHART_DAYS - 1 - i) * DAY_MS);
        const x = padL + i * slot + slot / 2;
        const newMonth = d.getMonth() !== prevMonth;
        prevMonth = d.getMonth();
        labels += `<line x1="${x.toFixed(1)}" y1="${padT + plotH}" x2="${x.toFixed(1)}" y2="${padT + plotH + 3}" stroke="var(--line-strong)" stroke-width="1" opacity="0.7"/>` +
            `<text x="${x.toFixed(1)}" y="${H - 5}" font-size="8" fill="${newMonth ? 'var(--accent)' : 'var(--faint)'}" text-anchor="middle"${newMonth ? ' font-weight="700"' : ''}>${d.getDate()}</text>`;
    }
    const navBtn = (act, icon, dis, title) =>
        `<button type="button" data-act="${act}" ${dis ? 'disabled' : ''} class="absolute top-1/2 -translate-y-1/2 z-10 w-7 h-7 rounded-full border border-line bg-panel text-muted hover:text-ink hover:border-line-strong transition disabled:opacity-40 disabled:cursor-not-allowed text-xs shadow-sm ${act === 'dash-prev' ? 'left-0.5' : 'right-0.5'}" title="${title}"><i class="fa-solid ${icon} text-[10px]"></i></button>`;
    box.innerHTML = `
        <div class="flex items-center justify-between gap-2 mb-1">
            <span class="text-[11px] text-faint">${total} tài liệu · ${fmtD(winStart)} – ${fmtD(winEnd)} · cao nhất ${max}/ngày</span>
            <button type="button" data-act="dash-cal" class="w-7 h-7 rounded-md border border-line bg-panel text-muted hover:text-accent hover:border-accent-line transition text-xs shrink-0" title="Chọn ngày cụ thể"><i class="fa-regular fa-calendar"></i></button>
        </div>
        <div class="relative" id="dash-chart-stage">
        <svg viewBox="0 0 ${W} ${H}" class="w-full" style="height:120px" role="img" aria-label="Biểu đồ đóng dấu 30 ngày">
            ${grid}
            <line x1="${padL}" y1="${padT + plotH}" x2="${W - 4}" y2="${padT + plotH}" stroke="var(--line-strong)" stroke-width="1"/>
            ${dayHits}${bars}${labels}
        </svg>
        ${navBtn('dash-prev', 'fa-chevron-left', !canPrev, 'Lùi 7 ngày')}
        ${navBtn('dash-next', 'fa-chevron-right', !canNext, 'Tiến 7 ngày')}
        </div>`;
    bindChartDrag();
}

// Kéo chuột ngang trên biểu đồ = lướt ngày (như vuốt carousel):
// kéo trực quan theo px, thả ra snap về số ngày nguyên gần nhất rồi render lại.
// 1 ngày ≈ clientWidth/30 px. Bỏ qua khi bắt đầu từ nút/mũi tên/link.
function bindChartDrag() {
    const stage = document.getElementById('dash-chart-stage');
    if (!stage || stage._dragBound) return;
    stage._dragBound = true;
    let startX = null, dx = 0;
    const svg = () => stage.querySelector('svg');
    stage.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || e.target.closest('button, a')) return;
        startX = e.clientX; dx = 0;
        try { stage.setPointerCapture(e.pointerId); } catch {}
        stage.classList.add('dragging');
    });
    stage.addEventListener('pointermove', (e) => {
        if (startX === null) return;
        dx = e.clientX - startX;
        const s = svg(); if (s) s.style.transform = `translateX(${dx}px)`;
    });
    const end = () => {
        if (startX === null) return;
        const w = stage.clientWidth || 1;
        const moved = Math.abs(dx);
        const days = Math.round(-dx / (w / CHART_DAYS));
        startX = null; dx = 0;
        stage.classList.remove('dragging');
        const s = svg(); if (s) s.style.transform = '';
        // Kéo thật (>4px) → chặn click bubble để không bật popup "ai upload"
        // của ngày tình cờ nằm dưới điểm thả chuột.
        if (moved > 4) {
            stage.addEventListener('click', (ev) => { ev.stopPropagation(); ev.preventDefault(); }, { capture: true, once: true });
        }
        if (days !== 0) shiftWindowDays(days);
    };
    stage.addEventListener('pointerup', end);
    stage.addEventListener('pointercancel', end);
}

// Click vào cột ngày trên biểu đồ → ai upload bao nhiêu tài liệu ngày đó.
// Dữ liệu lấy từ _dayActors đã gom sẵn lúc renderChart — không gọi RPC.
function showDayDetail(i) {
    const winEnd = _winEnd || dayMid(new Date());
    const d = new Date(winEnd.getTime() - (CHART_DAYS - 1 - i) * DAY_MS);
    const dateLbl = `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
    const slot = _dayActors?.[i];
    const entries = slot ? Object.entries(slot) : [];
    const unk = _dayUnknown?.[i];
    if (unk && unk.count) entries.push(['__unknown__', unk]); // event thiếu uploader — vẫn tính vào tổng
    entries.sort((a, b) => b[1].count - a[1].count);
    if (!entries.length) {
        return Swal.fire({
            title: `NGÀY ${dateLbl}`, icon: 'info',
            text: 'Không có tài liệu nào được đóng dấu trong ngày này.',
            background: 'var(--panel)', color: 'var(--ink)', confirmButtonColor: 'var(--accent)'
        });
    }
    const totalDay = entries.reduce((s, [, v]) => s + v.count, 0);
    // docId → tên file thật từ MongoDB batches (fallback: chính docId).
    // Chain không lưu tên file nên phải mượn metadata off-chain đã load sẵn.
    const nameOf = (() => {
        const m = {};
        for (const b of _batches || []) for (const f of (b.files || [])) {
            if (f.docId && f.fileName) m[f.docId] = f.fileName;
        }
        return (id) => m[id] || null;
    })();
    const CHIP_MAX = 12; // chip/file mỗi ví — phần còn lại gom "+N file khác", full list copy được
    const rows = entries.map(([addr, v]) => {
        const nameHtml = addr === '__unknown__'
            ? '<span class="text-faint italic text-xs">Không rõ ví upload (event cũ/thiếu metadata)</span>'
            : (window.getWalletName ? window.getWalletName(addr) : esc(shortAddr(addr)));
        const ids = v.docIds.slice(0, CHIP_MAX).map(id => {
            const fn = nameOf(id);
            const label = fn || shortId(id);
            const tip = fn ? `${fn} — ${id}` : id;
            return `<span class="inline-block text-[10px] bg-sunken border border-line rounded px-1.5 py-0.5 mr-1 mb-1 max-w-[180px] truncate align-middle" title="${esc(tip)}">${esc(label.length > 26 ? label.slice(0, 26) + '…' : label)}</span>`;
        }).join('');
        const more = v.count > CHIP_MAX ? `<span class="text-[10px] text-faint">+${v.count - CHIP_MAX} file khác</span>` : '';
        return `<div class="flex items-start gap-3 py-2 border-b border-line last:border-0">
            <div class="flex-1 min-w-0">
                <div class="text-sm text-ink">${nameHtml}</div>
                <div class="mt-1">${ids}${more}</div>
            </div>
            <span class="badge badge-accent shrink-0">${v.count} file</span>
        </div>`;
    }).join('');
    // Copy toàn bộ danh sách file của ngày (mọi ví) — phục vụ ngày upload hàng trăm file
    const copyDayList = async () => {
        const lines = [];
        for (const [addr, v] of entries) {
            const wname = addr === '__unknown__' ? 'Không rõ ví' : shortAddr(addr); // getWalletName trả HTML — clipboard cần text thuần
            for (const id of v.docIds) {
                const fn = nameOf(id);
                lines.push(`${fn ? fn + ' — ' : ''}${id} — ${wname}`);
            }
        }
        try {
            await navigator.clipboard.writeText(`Đóng dấu ngày ${dateLbl} — ${totalDay} tài liệu\n\n` + lines.join('\n'));
            const btn = document.getElementById('dash-day-copy');
            if (btn) { btn.innerHTML = '<i class="fa-solid fa-check mr-1"></i>Đã copy'; setTimeout(() => btn.innerHTML = '<i class="fa-regular fa-copy mr-1"></i>Sao chép danh sách', 2000); }
        } catch { /* clipboard bị chặn — bỏ qua êm */ }
    };
    Swal.fire({
        title: `ĐÓNG DẤU NGÀY ${dateLbl}`, icon: 'info', width: 'min(620px, 92vw)',
        html: `<p class="text-xs text-faint mb-2 text-left">${totalDay} tài liệu được đóng dấu — ${entries.length} ví tham gia</p>
            <div class="text-left max-h-[50vh] overflow-y-auto custom-scrollbar">${rows}</div>
            <button type="button" id="dash-day-copy" class="mt-3 w-full text-xs font-bold text-accent bg-accent-soft hover:bg-accent-soft border border-accent-line rounded-lg py-2 transition"><i class="fa-regular fa-copy mr-1"></i>Sao chép danh sách (${totalDay} file)</button>`,
        background: 'var(--panel)', color: 'var(--ink)', confirmButtonColor: 'var(--accent)', confirmButtonText: 'Đóng',
        didOpen: () => { document.getElementById('dash-day-copy')?.addEventListener('click', copyDayList); }
    });
}

// Dịch cửa sổ N ngày (dương = tiến tới ngày mới hơn), kẹp trong biên data.
// ‹ › dùng NAV_STEP_DAYS=7; kéo chuột truyền số ngày tự do.
const NAV_STEP_DAYS = 7;
async function shiftWindowDays(n) {
    if (!n) return;
    const bounds = await dataDayBounds();
    const todayMid = dayMid(new Date());
    const maxEnd = bounds ? bounds.max : todayMid;
    const minStart = bounds ? bounds.min : todayMid;
    const cur = _winEnd || maxEnd;
    let next = new Date(cur.getTime() + n * DAY_MS);
    const start = new Date(next.getTime() - (CHART_DAYS - 1) * DAY_MS);
    if (start < minStart) next = new Date(minStart.getTime() + (CHART_DAYS - 1) * DAY_MS);
    if (next > maxEnd) next = maxEnd;
    if (next.getTime() === cur.getTime()) return; // đã chạm biên
    _winEnd = next;
    _winFocus = -1;
    renderChart();
}

// Áp dụng ngày được chọn: cửa sổ 30 ngày căn ngày đó ở giữa + highlight cột.
function applyChartDate(picked) {
    const bounds = _dayBounds;
    const todayMid = dayMid(new Date());
    const maxEnd = bounds ? bounds.max : todayMid;
    const minD = bounds ? bounds.min : maxEnd;
    let end = new Date(picked.getTime() + (CHART_DAYS - 1 - 14) * DAY_MS);
    if (end > maxEnd) end = maxEnd;
    if (end.getTime() - (CHART_DAYS - 1) * DAY_MS < minD.getTime()) {
        end = new Date(minD.getTime() + (CHART_DAYS - 1) * DAY_MS);
    }
    _winEnd = end;
    const idx = CHART_DAYS - 1 - Math.floor((end - picked) / DAY_MS);
    _winFocus = (idx >= 0 && idx < CHART_DAYS) ? idx : -1;
    renderChart();
}

// 📅 : lịch compact — 2 dropdown Tháng/Năm + lưới ngày; ngày ngoài biên
// data bị disable.
async function showChartCalendar() {
    const bounds = await dataDayBounds();
    const todayMid = dayMid(new Date());
    const maxEnd = bounds ? bounds.max : todayMid;
    const minD = bounds ? bounds.min : maxEnd;
    let viewY = (_winEnd || maxEnd).getFullYear();
    let viewM = (_winEnd || maxEnd).getMonth();
    let picked = _winEnd || maxEnd;
    const WD = ['T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'CN'];
    const tMid = dayMid(new Date());
    const MONTHS = ['Tháng 1', 'Tháng 2', 'Tháng 3', 'Tháng 4', 'Tháng 5', 'Tháng 6', 'Tháng 7', 'Tháng 8', 'Tháng 9', 'Tháng 10', 'Tháng 11', 'Tháng 12'];

    const renderGrid = () => {
        const grid = document.getElementById('cal-grid');
        if (!grid) return;
        const first = new Date(viewY, viewM, 1);
        const lead = (first.getDay() + 6) % 7; // T2=0 … CN=6
        const daysIn = new Date(viewY, viewM + 1, 0).getDate();
        const selT = picked.getTime();
        let html = WD.map(w => `<span class="text-center text-[8px] font-bold text-faint py-0.5">${w}</span>`).join('');
        for (let i = 0; i < lead; i++) html += '<span></span>';
        for (let d = 1; d <= daysIn; d++) {
            const dt = new Date(viewY, viewM, d);
            const t = dt.getTime();
            const out = t < minD.getTime() || t > maxEnd.getTime();
            const isSel = t === selT, isToday = t === tMid.getTime();
            html += `<button type="button" data-cal-day="${t}" ${out ? 'disabled' : ''}
                class="cal-day ${isSel ? 'cal-sel' : ''} ${isToday && !isSel ? 'cal-today' : ''} ${out ? 'opacity-30' : ''}">${d}</button>`;
        }
        grid.innerHTML = html;
        // mũi tên ‹ › disable khi view đã chạm biên data
        const cur = viewY * 12 + viewM;
        const lo = minD.getFullYear() * 12 + minD.getMonth();
        const hi = maxEnd.getFullYear() * 12 + maxEnd.getMonth();
        const pv = document.getElementById('cal-prev'), nx = document.getElementById('cal-next');
        if (pv) pv.disabled = cur <= lo;
        if (nx) nx.disabled = cur >= hi;
    };

    const stepMonth = (dir) => {
        let y = viewY, m = viewM + dir;
        if (m < 0) { m = 11; y--; } else if (m > 11) { m = 0; y++; }
        const lo = minD.getFullYear() * 12 + minD.getMonth();
        const hi = maxEnd.getFullYear() * 12 + maxEnd.getMonth();
        const next = y * 12 + m;
        if (next < lo || next > hi) return;
        viewY = y; viewM = m;
        const sm = document.getElementById('cal-sel-m'), sy = document.getElementById('cal-sel-y');
        if (sm) sm.value = viewM;
        if (sy) sy.value = viewY;
        renderGrid();
    };

    const { isConfirmed } = await Swal.fire({
        title: 'CHỌN NGÀY',
        width: 'min(300px, 92vw)',
        html: `<div class="text-left">
            <div class="flex items-center gap-1 mb-2">
                <button type="button" id="cal-prev" class="cal-nav" title="Tháng trước">‹</button>
                <select id="cal-sel-m" class="cal-sel flex-1">${MONTHS.map((m, i) => `<option value="${i}" ${i === viewM ? 'selected' : ''}>${m}</option>`).join('')}</select>
                <select id="cal-sel-y" class="cal-sel flex-1">${Array.from({ length: maxEnd.getFullYear() - minD.getFullYear() + 1 }, (_, i) => minD.getFullYear() + i)
                    .map(y => `<option value="${y}" ${y === viewY ? 'selected' : ''}>${y}</option>`).join('')}</select>
                <button type="button" id="cal-next" class="cal-nav" title="Tháng sau">›</button>
            </div>
            <div id="cal-grid" class="grid grid-cols-7 gap-0.5"></div>
        </div>`,
        showCancelButton: true, confirmButtonText: 'Xem ngày này', cancelButtonText: 'Hủy',
        background: 'var(--panel)', color: 'var(--ink)', confirmButtonColor: 'var(--accent)',
        didOpen: () => {
            const grid = document.getElementById('cal-grid');
            grid?.addEventListener('click', (e) => {
                const b = e.target.closest('[data-cal-day]');
                if (!b || b.disabled) return;
                picked = new Date(Number(b.dataset.calDay));
                renderGrid();
            });
            document.getElementById('cal-sel-m')?.addEventListener('change', (e) => { viewM = Number(e.target.value); renderGrid(); });
            document.getElementById('cal-sel-y')?.addEventListener('change', (e) => { viewY = Number(e.target.value); renderGrid(); });
            document.getElementById('cal-prev')?.addEventListener('click', () => stepMonth(-1));
            document.getElementById('cal-next')?.addEventListener('click', () => stepMonth(1));
            renderGrid();
        }
    });
    if (isConfirmed) applyChartDate(picked);
}

function renderSys() {
    const box = $('dash-sys');
    if (!box) return;
    const net = CONFIG.HARDHAT_CHAIN_NAME || 'Sepolia Testnet';
    const contract = CONFIG.CONTRACT_ADDRESS || '';
    const lat = _metrics?.latency;
    const rows = [
        ['Mạng', `<span class="badge badge-ok"><i class="fa-solid fa-circle text-[8px] mr-1"></i>${esc(net)}</span>`],
        ['Contract', `<button type="button" data-act="copy" data-v="${esc(contract)}" class="font-mono text-xs text-accent hover:underline" title="Copy địa chỉ contract">${esc(shortAddr(contract))} <i class="fa-regular fa-copy text-[10px]"></i></button>`],
        ['Latency RPC', lat != null ? `<span class="text-ink font-semibold">${esc(String(lat))} ms</span>` : '<span class="text-faint">—</span>'],
        ['Block gần nhất', _latestBlock != null ? `<span class="font-mono text-xs text-ink">${esc(String(_latestBlock))}</span>` : '<span class="text-faint">—</span>'],
    ];
    box.innerHTML = `
        <h3 class="text-sm font-bold text-ink mb-3 flex items-center gap-2"><i class="fa-solid fa-server text-accent"></i>Trạng thái hệ thống</h3>
        <dl class="space-y-2 text-sm">${rows.map(([k, v]) => `
            <div class="flex items-center justify-between gap-3"><dt class="text-faint text-xs">${esc(k)}</dt><dd>${v}</dd></div>`).join('')}
        </dl>`;
}

function renderRole() {
    const box = $('dash-role');
    if (!box) return;
    const rank = _ctx?.rank;
    const isAdmin = !!_ctx?.isAdmin;
    const account = (_ctx?.account || '').toLowerCase();
    if (isAdmin) {
        // Admin đã có #dash-admin-row — panel phải tóm tắt phiên/key gần nhất
        const sessions = Array.isArray(_admin.sessions) ? _admin.sessions : null;
        const recent = (sessions || []).slice(0, 3);
        const keys = Array.isArray(_admin.keys) ? _admin.keys : null;
        const lastKey = keys && keys.filter(k => k.lastUsedAt).sort((a, b) => b.lastUsedAt - a.lastUsedAt)[0];
        const pending = Array.isArray(_admin.pending) ? _admin.pending : null;
        box.classList.remove('hidden');
        box.innerHTML = `
            <h3 class="text-sm font-bold text-ink mb-3 flex items-center gap-2"><i class="fa-solid fa-user-tie text-violet"></i>Tổng quan quản trị</h3>
            ${_errors.admin ? errStrip('admin', 'Không tải được dữ liệu quản trị') : `
            <div class="space-y-2 text-sm">
                <div class="flex justify-between"><span class="text-faint text-xs">Ví chờ duyệt</span><span class="text-warn font-semibold">${pending === null ? '—' : pending.length}</span></div>
                <div class="flex justify-between"><span class="text-faint text-xs">Phiên hoạt động (24h)</span><span class="text-ink font-semibold">${sessions === null ? '—' : sessions.length}</span></div>
                ${recent.map(s => `<div class="text-[11px] text-muted pl-3 border-l-2 border-line">${esc(s.deviceLabel || 'Thiết bị không rõ')} · ${esc(s.current ? 'hiện tại' : relTime(s.lastSeen ? s.lastSeen / 1000 : null))}</div>`).join('')}
                <div class="flex justify-between pt-1 border-t border-line"><span class="text-faint text-xs">API key dùng gần nhất</span><span class="text-ink font-semibold text-xs">${lastKey ? esc(new Date(lastKey.lastUsedAt).toLocaleString('vi-VN')) : '—'}</span></div>
                ${renderSigAnalysis()}
            </div>`}`;
        return;
    }
    if (rank > 0 && account) {
        // User (rank>0, không admin): tài liệu của tôi — đếm từ event, không gọi thêm RPC
        const revokedIds = new Set(_revoked.map(ev => ev.args?.[0]));
        const mine = _added.filter(ev => (ev.args?.[3] || '').toLowerCase() === account);
        const mineRevoked = mine.filter(ev => revokedIds.has(ev.args?.[0])).length;
        box.classList.remove('hidden');
        box.innerHTML = `
            <h3 class="text-sm font-bold text-ink mb-3 flex items-center gap-2"><i class="fa-solid fa-folder-open text-accent"></i>Tài liệu của tôi</h3>
            ${_errors.chain ? errStrip('chain', 'Không tải được dữ liệu on-chain') : `
            <div class="grid grid-cols-3 gap-2 text-center">
                <div><div class="text-lg font-bold text-ink">${mine.length}</div><div class="text-[10px] text-faint uppercase">Đã đóng dấu</div></div>
                <div><div class="text-lg font-bold text-ok">${mine.length - mineRevoked}</div><div class="text-[10px] text-faint uppercase">Hiệu lực</div></div>
                <div><div class="text-lg font-bold text-err">${mineRevoked}</div><div class="text-[10px] text-faint uppercase">Đã thu hồi</div></div>
            </div>`}`;
        return;
    }
    box.classList.add('hidden'); // Viewer: chỉ system panel
}

const SIG_TYPE_LABEL = {
    bad_signature: 'Chữ ký giả',
    not_required_signer: 'Sai người ký',
    self_signed: 'Tự ký tài liệu',
    stale_metadata: 'Metadata cũ',
    content_reuse: 'Tái sử dụng nội dung',
    doc_unavailable: 'Mất doc trên chain'
};
const SIG_SEV_COLOR = { high: 'text-err', medium: 'text-warn', low: 'text-faint' };

function renderSigAnalysis() {
    const sig = _admin.sigAnalysis;
    if (sig === null || sig === undefined) {
        return `<div class="pt-2 border-t border-line"><div class="text-[11px] font-bold text-faint uppercase mb-1">Phân tích chữ ký số</div><div class="text-[11px] text-faint">—</div></div>`;
    }
    if (!sig.success) {
        return `<div class="pt-2 border-t border-line"><div class="text-[11px] font-bold text-faint uppercase mb-1">Phân tích chữ ký số</div><div class="text-[11px] text-faint">Không khả dụng</div></div>`;
    }
    const st = sig.stats || {};
    const list = Array.isArray(sig.anomalies) ? sig.anomalies : [];
    const rows = list.slice(0, 5).map(a => `
        <div class="flex items-start gap-2 text-[11px] py-1 border-b border-line/50 last:border-0">
            <span class="${SIG_SEV_COLOR[a.severity] || 'text-faint'} font-bold shrink-0">${esc(SIG_TYPE_LABEL[a.type] || a.type)}</span>
            <span class="text-muted truncate" title="${esc(a.detail || '')}">${esc(shortId(a.docId))} · ${esc(shortAddr(a.signer))}</span>
        </div>`).join('');
    return `
        <div class="pt-2 border-t border-line">
            <div class="text-[11px] font-bold text-faint uppercase mb-1">Phân tích chữ ký số</div>
            <div class="text-[11px] text-muted">${st.totalSignatures ?? 0} chữ ký · ${st.documents ?? 0} tài liệu · ${st.uniqueSigners ?? 0} ví</div>
            ${list.length === 0
                ? '<div class="text-[11px] text-ok mt-1"><i class="fa-solid fa-circle-check mr-1"></i>Không phát hiện bất thường</div>'
                : `<div class="text-[11px] text-warn mt-1 font-semibold">${list.length} bất thường:</div>${rows}${list.length > 5 ? `<div class="text-[10px] text-faint mt-1">+${list.length - 5} mục khác</div>` : ''}`}
            <div class="text-[10px] text-faint mt-1">Chỉ cover chữ ký đang chờ (chưa seal)</div>
        </div>`;
}

function renderDetail() {
    const body = $('dash-detail-body');
    if (!body) return;
    if (_errors.db) { body.innerHTML = errStrip('db', 'Không tải được thống kê MongoDB'); return; }
    let files = 0, pub = 0, priv = 0, mb = 0;
    const sizeToMB = (s) => { // fileSize là chuỗi "x MB"/"x KB"/"x GB" — cùng logic sizeStringToMB phía server
        const n = parseFloat(s);
        if (!isFinite(n) || n <= 0) return 0;
        if (/GB/i.test(s)) return n * 1024;
        if (/KB/i.test(s)) return n / 1024;
        return n;
    };
    for (const b of _batches) {
        for (const f of (b.files || [])) {
            files++;
            if (f.visibility === 'public') pub++; else priv++;
            mb += sizeToMB(f.fileSize);
        }
    }
    const partnerCount = Object.keys(_partnerDocs).length;
    body.innerHTML = `
        <div class="grid grid-cols-2 md:grid-cols-4 gap-3 text-center">
            <div><div class="text-lg font-bold text-ink">${_batches.length}</div><div class="text-[10px] text-faint uppercase">Số batch</div></div>
            <div><div class="text-lg font-bold text-ink">${files}</div><div class="text-[10px] text-faint uppercase">Tổng file</div></div>
            <div><div class="text-lg font-bold text-info">${pub}</div><div class="text-[10px] text-faint uppercase">Công khai</div></div>
            <div><div class="text-lg font-bold text-muted">${priv}</div><div class="text-[10px] text-faint uppercase">Riêng tư · ${mb.toFixed(1)} MB</div></div>
        </div>
        <div class="mt-3 text-xs text-faint">Tài liệu đối tác: <span class="text-ink font-semibold">${partnerCount}</span> bản ghi — nguồn: Database</div>`;
}

function renderAll() {
    renderKpis();
    renderAdminRow();
    renderSys();
    renderRole();
    renderDetail();
    renderFeed();
    renderChart(); // async — tự quản skeleton, không chặn KPI
}

// Cuộn tới panel "Tổng quan quản trị" (chứa phân tích chữ ký số)
window.scrollToSigPanel = () => {
    document.getElementById('dash-role')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
};

// ---------------- PUBLIC API ----------------

export function initDashboard(ctx) {
    dbg('initDashboard called');
    const accountChanged = _ctx && _ctx.account !== ctx.account;
    _ctx = ctx;
    if (accountChanged) {
        // Đổi ví → reset toàn bộ state + cache phiên
        _metrics = null; _added = []; _revoked = []; _batches = [];
        _partnerDocs = {}; _admin = { pending: null, sessions: null, keys: null, sigAnalysis: null };
        _errors = {}; _blockTs = {}; _latestBlock = null; _lastRefresh = 0;
        _dayActors = null; _dayUnknown = null; _winEnd = null; _winFocus = -1; _dayBounds = null; _edgeEnd = null;
    }
    if (!_listenerBound) {
        _listenerBound = true;
        document.addEventListener('click', (e) => {
            const btn = e.target.closest('#tab-dashboard [data-act="dash-retry"]');
            if (btn) {
                const src = btn.dataset.src;
                if (src) loadSource(src, SRC_TIMEOUT_MS);
                return;
            }
            const dayEl = e.target.closest && e.target.closest('#tab-dashboard [data-act="dash-day"]');
            if (dayEl) { showDayDetail(Number(dayEl.dataset.i)); return; }
            const navEl = e.target.closest && e.target.closest('#tab-dashboard [data-act="dash-prev"], #tab-dashboard [data-act="dash-next"], #tab-dashboard [data-act="dash-cal"]');
            if (navEl && !navEl.disabled) {
                const a = navEl.dataset.act;
                if (a === 'dash-prev') shiftWindowDays(-NAV_STEP_DAYS);
                else if (a === 'dash-next') shiftWindowDays(NAV_STEP_DAYS);
                else showChartCalendar();
            }
        });
        // Vào tab dashboard → refresh (throttle 30s lo chi phí RPC)
        document.addEventListener('bdi:tab', (e) => {
            if (e.detail?.tabId === 'tab-dashboard') refreshDashboard();
        });
    }
    refreshDashboard(true);
}

export function refreshDashboard(force = false) {
    if (!_ctx) { dbg('refresh: _ctx null — chưa init'); return Promise.resolve(); }
    dbg(`refresh (force=${force}, throttled=${!force && Date.now() - _lastRefresh < THROTTLE_MS})`);
    const now = Date.now();
    if (!force && now - _lastRefresh < THROTTLE_MS) return Promise.resolve();
    if (_inflight) return _inflight;
    _lastRefresh = now;
    _inflight = (async () => {
        const jobs = [['chain'], ['db']];
        if (_ctx.isAdmin) jobs.push(['admin']);
        // Mỗi nguồn render độc lập (loadSource đã renderAll sau khi xong) —
        // nguồn nhanh hiện trước, nguồn treo chỉ hiện error strip sau timeout
        await Promise.allSettled(jobs.map(([s]) => loadSource(s, SRC_TIMEOUT_MS)));
    })().finally(() => { _inflight = null; });
    return _inflight;
}

// Đăng xuất/đổi ví — main.js gọi để xóa state + bỏ throttle
export function resetDashboard() {
    _ctx = null;
    _metrics = null; _added = []; _revoked = []; _batches = [];
    _partnerDocs = {}; _admin = { pending: null, sessions: null, keys: null, sigAnalysis: null };
    _errors = {}; _blockTs = {}; _latestBlock = null;
    _lastRefresh = 0; _inflight = null; _dayActors = null; _dayUnknown = null;
    _winEnd = null; _winFocus = -1; _dayBounds = null; _edgeEnd = null;
}

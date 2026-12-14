import { CONFIG } from './config.js?v=20261221';

// =====================================================================
// WIDGET CHAT HỖ TRỢ nổi (góc phải dưới) — dùng chung cho index/verify/partner.
// Tự đọc JWT từ sessionStorage (bdi_jwt/bdi_addr do apiService.loginWithWallet
// ghi lại). Chưa đăng nhập ví → panel báo cần kết nối ví, không gọi API.
// Polling 5s khi panel đang mở; tin mới tải dần qua tham số ?after=.
// =====================================================================

const POLL_MS = 5000;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function token() { return sessionStorage.getItem('bdi_jwt') || ''; }
function myAddr() { return (sessionStorage.getItem('bdi_addr') || '').toLowerCase(); }

// JWT còn hạn? — FAB chỉ hiện sau khi user đăng nhập ví thành công
function tokenValid() {
    const t = token();
    if (!t) return false;
    try {
        const p = JSON.parse(atob(t.split('.')[1]));
        return p.exp * 1000 > Date.now();
    } catch { return false; }
}

async function api(path, opts = {}) {
    const res = await fetch(`${CONFIG.API_BASE}${path}`, {
        ...opts,
        headers: { 'Content-Type': 'application/json', ...(token() ? { Authorization: `Bearer ${token()}` } : {}), ...(opts.headers || {}) }
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        const err = new Error(data.message || `HTTP ${res.status}`);
        err.status = res.status;
        throw err;
    }
    return data;
}

const fmtTime = (ms) => {
    const d = new Date(Number(ms));
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')} ${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}`;
};

export function initChatWidget() {
    if (document.getElementById('chat-fab')) return; // tránh nhân đôi nếu gọi 2 lần

    const root = document.createElement('div');
    root.id = 'chat-widget';
    root.innerHTML = `
        <button type="button" id="chat-fab" title="Hỗ trợ trực tuyến" aria-label="Mở chat hỗ trợ">
            <i class="fa-solid fa-headset"></i>
            <span id="chat-dot" class="chat-dot hidden"></span>
        </button>
        <div id="chat-panel" class="hidden">
            <div class="chat-head">
                <div class="chat-head-txt">
                    <b>Hỗ trợ hệ thống</b>
                    <span id="chat-status">Đang kết nối…</span>
                </div>
                <button type="button" id="chat-close" title="Đóng"><i class="fa-solid fa-xmark"></i></button>
            </div>
            <div id="chat-body" class="chat-body"></div>
            <div id="chat-login-hint" class="chat-login-hint hidden">
                <i class="fa-solid fa-wallet"></i>
                <p>Bạn cần <b>kết nối ví &amp; đăng nhập</b> để sử dụng hỗ trợ.<br>Quay lại trang chính và đăng nhập ví của bạn.</p>
            </div>
            <div id="chat-input-row" class="chat-input-row hidden">
                <input id="chat-input" type="text" maxlength="2000" placeholder="Nhập tin nhắn…" autocomplete="off">
                <button type="button" id="chat-send" title="Gửi"><i class="fa-solid fa-paper-plane"></i></button>
            </div>
        </div>`;
    document.body.appendChild(root);

    const fab = document.getElementById('chat-fab');
    const panel = document.getElementById('chat-panel');
    const body = document.getElementById('chat-body');
    const statusEl = document.getElementById('chat-status');
    const hintEl = document.getElementById('chat-login-hint');
    const inputRow = document.getElementById('chat-input-row');
    const input = document.getElementById('chat-input');
    const dot = document.getElementById('chat-dot');

    let open = false, lastAt = 0, msgs = [], pollTimer = null, sending = false;
    let fabVisible = false;

    // FAB chỉ hiện sau khi đăng nhập ví (JWT còn hạn). Trên index.html còn
    // phải đã QUA màn login (app-container hiện) — JWT cũ còn hạn trong
    // sessionStorage không được làm widget hiện trên trang đăng nhập.
    // Kiểm tra mỗi 2s — đăng nhập/đăng xuất xảy ra trong cùng tab nên
    // event 'storage' không bắn.
    const appReady = () => {
        const app = document.getElementById('app-container');
        const login = document.getElementById('login-screen');
        if (app && login) return !app.classList.contains('hidden') && login.classList.contains('hidden');
        return true; // verify/partner không có màn login
    };
    fab.style.display = 'none';
    setInterval(() => {
        const ok = tokenValid() && appReady();
        if (ok === fabVisible) return;
        fabVisible = ok;
        fab.style.display = ok ? 'flex' : 'none';
        if (!ok) { msgs = []; lastAt = 0; closePanel(); }
    }, 2000);

    const scrollDown = () => { body.scrollTop = body.scrollHeight; };

    const renderMsgs = () => {
        if (!msgs.length) {
            body.innerHTML = '<div class="chat-empty">Chưa có tin nhắn — hãy hỏi bất cứ điều gì về hệ thống.</div>';
            return;
        }
        body.innerHTML = msgs.map(m => `
            <div class="chat-msg ${m.from === 'user' ? 'me' : 'them'}">
                <div class="chat-bubble">${esc(m.text)}<span class="chat-time">${fmtTime(m.at)}${m.from === 'user' ? (m.read ? ' · đã đọc' : ' · đã gửi') : ''}</span></div>
            </div>`).join('');
        scrollDown();
    };

    const refresh = async (full = false) => {
        if (!tokenValid()) { setAuthUI(false); return; }
        try {
            const res = await api(`/chat/messages${full || !lastAt ? '' : `?after=${lastAt}`}`);
            const list = res.messages || [];
            if (full) { msgs = []; }
            const seen = new Set(msgs.map(m => m.id));
            msgs = msgs.concat(list.filter(m => !seen.has(m.id)));
            if (list.length) lastAt = Math.max(...list.map(m => Number(m.at) || 0), lastAt);
            renderMsgs();
            setAuthUI(true);
        } catch (e) {
            console.error('[chat]', e);
            if (e.status === 401 || e.status === 403 || !tokenValid()) setAuthUI(false);
            else statusEl.textContent = 'Lỗi kết nối — thử lại sau';
        }
    };

    const setAuthUI = (ok) => {
        statusEl.textContent = ok ? 'Admin sẽ trả lời sớm nhất có thể' : 'Ngoại tuyến';
        hintEl.classList.toggle('hidden', ok);
        inputRow.classList.toggle('hidden', !ok);
        body.classList.toggle('hidden', !ok);
    };

    const openPanel = async () => {
        open = true;
        panel.classList.remove('hidden');
        fab.classList.add('chat-fab-open');
        await refresh(true);
        if (!pollTimer) pollTimer = setInterval(() => { if (open) refresh(); }, POLL_MS);
        input.focus();
    };
    const closePanel = () => {
        open = false;
        panel.classList.add('hidden');
        fab.classList.remove('chat-fab-open');
        if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    };

    fab.addEventListener('click', () => open ? closePanel() : openPanel());
    document.getElementById('chat-close').addEventListener('click', closePanel);

    const send = async () => {
        const text = input.value.trim();
        if (!text || sending) return;
        sending = true;
        try {
            const res = await api('/chat/messages', { method: 'POST', body: JSON.stringify({ text }) });
            const m = res.message;
            msgs.push(m);
            lastAt = Math.max(Number(m.at) || 0, lastAt);
            input.value = '';
            renderMsgs();
        } catch (e) {
            statusEl.textContent = e.message || 'Gửi thất bại';
        } finally { sending = false; }
    };
    document.getElementById('chat-send').addEventListener('click', send);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') send(); });

    // Đổi ví/đăng xuất trong tab → ẩn panel-state cũ, poll lại từ đầu
    window.addEventListener('storage', (e) => {
        if (e.key === 'bdi_jwt' || e.key === 'bdi_addr') { msgs = []; lastAt = 0; if (open) refresh(true); }
    });
}

if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initChatWidget);
    else initChatWidget();
}

import { CONFIG } from './config.js?v=20261221';
import { matchFaq, FAQ_CHIPS } from './chatFaq.js?v=20261231';

// =====================================================================
// WIDGET HỖ TRỢ nổi (góc phải dưới) — index/verify/partner.
// - FAB chỉ hiện khi đã đăng nhập ví (JWT còn hạn) VÀ không phải admin
//   (admin trả lời qua trang "Hỗ Trợ Trực Tuyến", không tự chat với mình).
// - Mặc định là BOT FAQ: trả lời nhanh câu hỏi thường gặp, không lưu DB.
//   Không khớp FAQ hoặc bấm "Gặp hỗ trợ viên" → chuyển sang chat thật với admin.
// - Chat thật: polling 5s khi panel mở, tải dần qua ?after=.
// =====================================================================

const POLL_MS = 5000;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function token() { return sessionStorage.getItem('bdi_jwt') || ''; }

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
                <button type="button" id="chat-escalate" class="chat-esc" title="Gặp hỗ trợ viên"><i class="fa-solid fa-user-headset"></i></button>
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
    const escBtn = document.getElementById('chat-escalate');

    let open = false, lastAt = 0, msgs = [], pollTimer = null, sending = false;
    let mode = 'bot';           // 'bot' = FAQ tự động | 'admin' = chat thật với admin
    let localSeq = 0;
    let fabVisible = false, adminUser = false, adminProbed = false;
    let lastAddr = '';          // phát hiện đổi ví trong cùng tab (storage event không bắn same-tab)

    // FAB chỉ hiện sau khi đăng nhập ví (JWT còn hạn) và không phải admin.
    // Trên index.html còn phải đã QUA màn login (app-container hiện).
    const appReady = () => {
        const app = document.getElementById('app-container');
        const login = document.getElementById('login-screen');
        if (app && login) return !app.classList.contains('hidden') && login.classList.contains('hidden');
        return true; // verify/partner không có màn login
    };
    fab.style.display = 'none';
    setInterval(() => {
        const addr = (sessionStorage.getItem('bdi_addr') || '').toLowerCase();
        if (addr !== lastAddr) { // đổi ví/đăng xuất-đăng nhập trong cùng tab
            lastAddr = addr;
            adminProbed = false; adminUser = false;
            msgs = []; lastAt = 0; mode = 'bot';
            if (open) refresh(true);
        }
        const ok = tokenValid() && appReady() && !adminUser;
        if (ok === fabVisible) return;
        fabVisible = ok;
        fab.style.display = ok ? 'flex' : 'none';
        if (!ok) { msgs = []; lastAt = 0; closePanel(); }
    }, 2000);

    // Phát hiện admin 1 lần mỗi phiên: admin gọi được /conversations (200),
    // user thường bị 403 → admin không thấy widget (họ trả lời ở trang Hỗ Trợ).
    const probeAdmin = async () => {
        if (adminProbed || adminUser) return;
        adminProbed = true;
        try {
            await api('/chat/conversations');
            adminUser = true;
            if (fabVisible) { fabVisible = false; fab.style.display = 'none'; closePanel(); }
        } catch { /* 403/lỗi mạng → coi như user thường */ }
    };

    const scrollDown = () => { body.scrollTop = body.scrollHeight; };

    const bubbleHtml = (m) => `
        <div class="chat-msg ${m.from === 'user' || m.from === 'user-local' ? 'me' : m.from === 'bot-local' ? 'bot' : 'them'}">
            <div class="chat-bubble">${esc(m.text)}${(m.from === 'user' || m.from === 'user-local') && m.at ? `<span class="chat-time">${fmtTime(m.at)}${m.read ? ' · đã đọc' : ' · đã gửi'}</span>` : ''}</div>
        </div>`;

    const welcomeHtml = () => `
        <div class="chat-welcome">
            <i class="fa-solid fa-robot"></i>
            <p>Xin chào! Mình là trợ lý ảo — trả lời nhanh các câu hỏi thường gặp.<br>Cần gặp người thật? Bấm <b>Gặp hỗ trợ viên</b>.</p>
            <div class="chat-chips">${FAQ_CHIPS.map(c => `<button type="button" class="chat-chip" data-faq="${esc(c)}">${esc(c)}</button>`).join('')}</div>
        </div>`;

    const renderMsgs = () => {
        if (!msgs.length) {
            body.innerHTML = welcomeHtml();
            bindChips();
            return;
        }
        body.innerHTML = msgs.map(bubbleHtml).join('');
        scrollDown();
    };

    const bindChips = () => {
        body.querySelectorAll('[data-faq]').forEach(b => b.addEventListener('click', () => {
            input.value = b.dataset.faq;
            send();
        }));
    };

    const pushLocal = (from, text) => {
        msgs.push({ id: `local-${++localSeq}`, from, text, at: Date.now() });
        renderMsgs();
    };

    const refresh = async (full = false) => {
        if (!tokenValid()) { setAuthUI(false); return; }
        try {
            const res = await api(`/chat/messages${full || !lastAt ? '' : `?after=${lastAt}`}`);
            const list = res.messages || [];
            // Tin local (bot FAQ + câu hỏi user ở chế độ bot) không lưu DB —
            // giữ lại và xếp SAU tin server vì chúng mới nhất
            const locals = msgs.filter(m => m.from === 'bot-local' || m.from === 'user-local');
            msgs = list.concat(locals);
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
        statusEl.textContent = mode === 'admin' ? 'Admin sẽ trả lời sớm nhất có thể' : 'Trợ lý ảo — sẵn sàng hỗ trợ';
        hintEl.classList.toggle('hidden', ok);
        inputRow.classList.toggle('hidden', !ok);
        body.classList.toggle('hidden', !ok);
        escBtn.classList.toggle('hidden', mode !== 'bot');
    };

    const toAdminMode = () => {
        if (mode === 'admin') return;
        mode = 'admin';
        setAuthUI(true);
        statusEl.textContent = 'Đang kết nối hỗ trợ viên…';
        // báo nhẹ trong khung chat để user biết đã chuyển kênh
        pushLocal('bot-local', 'Bạn đang chat với hỗ trợ viên — tin nhắn sẽ được admin trả lời.');
    };

    const openPanel = async () => {
        open = true;
        panel.classList.remove('hidden');
        fab.classList.add('chat-fab-open');
        setAuthUI(tokenValid());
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
    escBtn.addEventListener('click', () => {
        // Báo admin biết user muốn gặp người — server tạo notification cho ADMIN/QUẢN LÝ
        const t = input.value.trim();
        api('/chat/escalate', { method: 'POST', body: JSON.stringify(t ? { text: t } : {}) }).catch(() => {});
        toAdminMode();
        input.focus();
    });

    // Hỏi bot AI (server): FAQ → tra cứu tài liệu → Gemini
    const askBot = async (text) => {
        try {
            const history = msgs.slice(-6).map(m => ({
                from: (m.from === 'user' || m.from === 'user-local') ? 'user' : 'bot',
                text: m.text
            }));
            return await api('/chat/bot', { method: 'POST', body: JSON.stringify({ text, history }) });
        } catch (e) { console.error('[chat-bot]', e); return null; }
    };

    const send = async () => {
        const text = input.value.trim();
        if (!text || sending) return;

        // Chế độ bot: FAQ từ khóa trước (tức thì) → miss thì hỏi bot AI
        // (tra cứu tài liệu + Gemini) → bí thì chuyển sang chat admin
        if (mode === 'bot') {
            const hit = matchFaq(text);
            if (hit && hit.answer) {
                input.value = '';
                pushLocal('user-local', text);
                pushLocal('bot-local', hit.answer);
                return;
            }
            if (!(hit && hit.escalate)) {
                sending = true;
                statusEl.textContent = 'Bot đang tra cứu…';
                const res = await askBot(text);
                sending = false;
                setAuthUI(true);
                if (res && res.type === 'answer' && res.answer) {
                    input.value = '';
                    pushLocal('user-local', text);
                    pushLocal('bot-local', res.answer);
                    return;
                }
            }
            toAdminMode(); // FAQ bảo gặp admin / AI bí / API lỗi → kênh người thật
        }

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

    // Lần đầu có JWT hợp lệ → probe admin 1 lần
    setInterval(() => { if (tokenValid() && !adminProbed) probeAdmin(); }, 2000);

    // Đổi ví/đăng xuất trong tab → reset state, poll lại từ đầu
    window.addEventListener('storage', (e) => {
        if (e.key === 'bdi_jwt' || e.key === 'bdi_addr') { msgs = []; lastAt = 0; mode = 'bot'; if (open) refresh(true); }
    });
}

if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initChatWidget);
    else initChatWidget();
}

import { CONFIG } from './config.js?v=20261221';
import { matchFaq, FAQ_CHIPS_BASIC, FAQ_CHIPS_VIEWER, FAQ_CHIPS_STAFF } from './chatFaq.js?v=20261225';

// =====================================================================
// WIDGET HỖ TRỢ nổi (góc phải dưới) — index/verify/partner.
// - 2 nút tròn: 🎧 Hỗ trợ trực tuyến và 🤖 Bot trợ lý ảo.
// - FAB hiện cho MỌI ví đã đăng nhập (JWT còn hạn).
// - Staff (QUẢN LÝ/ADMIN): nút 🎧 hiện badge đỏ = số hội thoại user chưa
//   đọc (poll /chat/conversations 15s); bấm vào mở NGAY trong widget một
//   "hộp thư hỗ trợ" — danh sách hội thoại → chọn ví → trả lời, không cần
//   rời trang. Bot vẫn dùng bình thường.
// - 1 panel dùng chung: mode 'bot' trả lời tự động không lưu DB;
//   mode 'live' chat thật, polling 5s khi panel mở, tải dần qua ?after=.
//   Với staff, mode 'live' = hộp thư hỗ trợ (staffInbox): list hội thoại
//   hoặc thread của 1 ví user (gửi kèm toWallet).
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
    if (document.getElementById('chat-widget')) return; // tránh nhân đôi nếu gọi 2 lần

    const root = document.createElement('div');
    root.id = 'chat-widget';
    root.innerHTML = `
        <div id="chat-panel" class="hidden">
            <div class="chat-head">
                <div class="chat-head-txt">
                    <b id="chat-title">Trợ lý ảo</b>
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
        </div>
        <button type="button" id="chat-fab-live" title="Hỗ trợ trực tuyến" aria-label="Mở chat hỗ trợ trực tuyến">
            <i class="fa-solid fa-headset"></i>
            <span id="chat-badge" class="chat-badge hidden">0</span>
        </button>
        <button type="button" id="chat-fab-bot" title="Trợ lý ảo" aria-label="Mở trợ lý ảo">
            <i class="fa-solid fa-robot"></i>
        </button>`;
    document.body.appendChild(root);

    const panel = document.getElementById('chat-panel');
    const body = document.getElementById('chat-body');
    const titleEl = document.getElementById('chat-title');
    const statusEl = document.getElementById('chat-status');
    const hintEl = document.getElementById('chat-login-hint');
    const inputRow = document.getElementById('chat-input-row');
    const input = document.getElementById('chat-input');
    const escBtn = document.getElementById('chat-escalate');
    const fabLive = document.getElementById('chat-fab-live');
    const fabBot = document.getElementById('chat-fab-bot');
    const fabs = [fabLive, fabBot];

    const badgeEl = document.getElementById('chat-badge');
    let open = false, lastAt = 0, msgs = [], pollTimer = null, sending = false;
    let mode = 'bot';           // 'bot' = trợ lý ảo | 'live' = chat thật với admin/quản lý
    let openVia = 'bot';        // nút FAB đã mở panel — để highlight đúng nút
    let localSeq = 0;
    let fabVisible = false, staffUser = false, staffProbed = false;
    let lastAddr = '';          // phát hiện đổi ví trong cùng tab (storage event không bắn same-tab)
    let chipSet = FAQ_CHIPS_BASIC; // chip gợi ý theo vai trò — staff thấy thêm câu hỏi quản trị
    let roleProbed = false;
    let staffInbox = false;   // staff đang dùng hộp thư hỗ trợ trong widget
    let staffWallet = null;   // ví user đang xem thread (null = đang xem danh sách)
    let convos = [];          // cache danh sách hội thoại cho staff

    // FAB chỉ hiện sau khi đăng nhập ví (JWT còn hạn) và không phải
    // admin/quản lý. Trên index.html còn phải đã QUA màn login.
    const appReady = () => {
        const app = document.getElementById('app-container');
        const login = document.getElementById('login-screen');
        if (app && login) return !app.classList.contains('hidden') && login.classList.contains('hidden');
        return true; // verify/partner không có màn login
    };
    fabs.forEach(f => { f.style.display = 'none'; });
    setInterval(() => {
        const addr = (sessionStorage.getItem('bdi_addr') || '').toLowerCase();
        if (addr !== lastAddr) { // đổi ví/đăng xuất-đăng nhập trong cùng tab
            lastAddr = addr;
            staffProbed = false; staffUser = false; roleProbed = false;
            chipSet = FAQ_CHIPS_BASIC;
            msgs = []; lastAt = 0; mode = 'bot'; openVia = 'bot';
            staffInbox = false; staffWallet = null; convos = [];
            badgeEl.classList.add('hidden');
            if (open) refresh(true);
        }
        const ok = tokenValid() && appReady();
        if (ok === fabVisible) return;
        fabVisible = ok;
        fabs.forEach(f => { f.style.display = ok ? 'flex' : 'none'; });
        if (!ok) { msgs = []; lastAt = 0; closePanel(); }
    }, 2000);

    // Phát hiện staff (QUẢN LÝ/ADMIN) 1 lần mỗi phiên: staff gọi được
    // /conversations (200) → hiện badge đếm hội thoại chưa đọc trên nút 🎧.
    // Staff bấm 🎧 sẽ được điều hướng tới trang "Hỗ Trợ Trực Tuyến".
    const probeStaff = async () => {
        if (staffProbed) return;
        staffProbed = true;
        try {
            await api('/chat/conversations');
            staffUser = true;
            pollUnread();
        } catch { /* 403/lỗi mạng → user thường */ }
    };

    // Badge đỏ = tổng tin user chưa đọc trên mọi hội thoại.
    // Ẩn khi đang đứng ở trang Hỗ Trợ Trực Tuyến (đã thấy danh sách rồi).
    const pollUnread = async () => {
        if (!staffUser) return;
        try {
            const res = await api('/chat/conversations');
            const total = (res.conversations || []).reduce((s, c) => s + (c.unread || 0), 0);
            badgeEl.textContent = total > 99 ? '99+' : String(total);
            // Ẩn khi đang mở hộp thư hỗ trợ trong widget (đã thấy danh sách)
            // hoặc đang đứng ở trang Hỗ Trợ Trực Tuyến trên index.html
            const onSupportPage = (() => {
                const t = document.getElementById('tab-support');
                return t && !t.classList.contains('hidden');
            })();
            badgeEl.classList.toggle('hidden', total === 0 || onSupportPage || (open && staffInbox));
        } catch { /* giữ nguyên badge cũ khi lỗi mạng */ }
    };
    setInterval(pollUnread, 15000);

    const scrollDown = () => { body.scrollTop = body.scrollHeight; };

    // Trong hộp thư staff: 'user' (khách) nằm TRÁI, 'admin' (staff trả lời,
    // kể cả đồng nghiệp khác) nằm PHẢI. Ngoài staff giữ nguyên quy ước cũ.
    const bubbleHtml = (m) => {
        const mine = staffInbox ? m.from === 'admin' : (m.from === 'user' || m.from === 'user-local');
        const cls = mine ? 'me' : (m.from === 'bot-local' ? 'bot' : 'them');
        const showTime = staffInbox || m.from === 'user' || m.from === 'user-local';
        const suffix = m.read ? ' · đã đọc' : (staffInbox ? '' : ' · đã gửi');
        return `
        <div class="chat-msg ${cls}">
            <div class="chat-bubble">${esc(m.text)}${showTime && m.at ? `<span class="chat-time">${fmtTime(m.at)}${suffix}</span>` : ''}</div>
        </div>`;
    };

    const welcomeHtml = () => `
        <div class="chat-welcome">
            <i class="fa-solid fa-robot"></i>
            <p>Xin chào! Mình là trợ lý ảo — trả lời nhanh các câu hỏi thường gặp và tra cứu tài liệu.<br>Cần gặp người thật? Bấm <b>Gặp hỗ trợ viên</b>.</p>
            <div class="chat-chips">${chipSet.map(c => `<button type="button" class="chat-chip" data-faq="${esc(c)}">${esc(c)}</button>`).join('')}</div>
        </div>`;

    const liveEmptyHtml = () => `
        <div class="chat-welcome">
            <i class="fa-solid fa-headset"></i>
            <p>Đây là kênh <b>hỗ trợ trực tuyến</b> — nhắn tin, đội ngũ hỗ trợ sẽ trả lời sớm nhất có thể.</p>
        </div>`;

    const shortAddr = (a) => (a && a.length > 12) ? `${a.slice(0, 6)}…${a.slice(-4)}` : (a || '');

    // Danh sách hội thoại cho staff — mỗi dòng: ví rút gọn, preview tin cuối,
    // badge số tin chưa đọc, giờ hoạt động cuối
    const convoListHtml = () => {
        if (!convos.length) {
            return `<div class="chat-welcome"><i class="fa-solid fa-inbox"></i><p>Chưa có hội thoại nào.</p></div>`;
        }
        return convos.map(c => `
            <button type="button" class="chat-conv" data-wallet="${esc(c.wallet)}">
                <div class="chat-conv-top">
                    <b>${esc(shortAddr(c.wallet))}</b>
                    <span class="chat-conv-meta">${c.unread ? `<i class="chat-conv-unread">${c.unread}</i>` : ''}<span class="chat-time">${fmtTime(c.lastAt)}</span></span>
                </div>
                <div class="chat-conv-last">${c.lastFrom === 'user' ? '👤 ' : ''}${esc(c.lastText || '')}</div>
            </button>`).join('');
    };

    const renderConvos = () => {
        body.innerHTML = convoListHtml();
        body.querySelectorAll('[data-wallet]').forEach(b => b.addEventListener('click', () => {
            staffWallet = b.dataset.wallet;
            msgs = []; lastAt = 0;
            refresh(true);
        }));
    };

    const renderMsgs = () => {
        if (staffInbox && !staffWallet) { renderConvos(); return; }
        if (staffInbox && staffWallet) {
            body.innerHTML = `<button type="button" class="chat-back" data-back="1"><i class="fa-solid fa-arrow-left"></i> Danh sách hội thoại</button>`
                + (msgs.length ? msgs.map(bubbleHtml).join('') : `<div class="chat-welcome"><i class="fa-solid fa-comments"></i><p>Chưa có tin nhắn với ${esc(shortAddr(staffWallet))}.</p></div>`);
            body.querySelector('[data-back]')?.addEventListener('click', () => {
                staffWallet = null; msgs = []; lastAt = 0;
                refresh(true);
            });
            scrollDown();
            return;
        }
        if (!msgs.length) {
            body.innerHTML = mode === 'bot' ? welcomeHtml() : liveEmptyHtml();
            bindChips();
            return;
        }
        // Chế độ bot: ghim hàng chip gợi ý dưới đáy sau MỌI câu trả lời —
        // user bấm câu khác mà không cần gõ lại từ đầu
        body.innerHTML = msgs.map(bubbleHtml).join('')
            + (mode === 'bot' ? `<div class="chat-chips chat-chips-bottom">${chipSet.map(c => `<button type="button" class="chat-chip" data-faq="${esc(c)}">${esc(c)}</button>`).join('')}</div>` : '');
        bindChips();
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
            // Staff đang xem danh sách hội thoại → tải list thay vì thread
            if (staffInbox && !staffWallet) {
                const res = await api('/chat/conversations');
                convos = res.conversations || [];
                renderConvos();
                setAuthUI(true);
                return;
            }
            // Staff đang trong thread của 1 ví user → ?wallet=; user thường → của mình
            const q = staffInbox && staffWallet
                ? `?wallet=${encodeURIComponent(staffWallet)}${full || !lastAt ? '' : `&after=${lastAt}`}`
                : (full || !lastAt ? '' : `?after=${lastAt}`);
            const res = await api(`/chat/messages${q}`);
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

    const applyModeUI = () => {
        titleEl.textContent = mode === 'bot' ? 'Trợ lý ảo' : 'Hỗ trợ trực tuyến';
        escBtn.classList.toggle('hidden', mode !== 'bot');
        fabs.forEach(f => f.classList.toggle('chat-fab-open', f === (openVia === 'live' ? fabLive : fabBot)));
        if (!msgs.length || staffInbox) renderMsgs();
    };

    const setAuthUI = (ok) => {
        statusEl.textContent = staffInbox
            ? (staffWallet ? `Đang chat với ${shortAddr(staffWallet)}` : 'Chọn hội thoại cần trả lời')
            : (mode === 'live' ? 'Đội ngũ hỗ trợ sẽ trả lời sớm nhất' : 'Trợ lý ảo — sẵn sàng hỗ trợ');
        hintEl.classList.toggle('hidden', ok);
        // Staff đang xem danh sách hội thoại → ẩn ô nhập (chưa chọn ai để trả lời)
        inputRow.classList.toggle('hidden', !ok || (staffInbox && !staffWallet));
        body.classList.toggle('hidden', !ok);
        input.placeholder = staffInbox ? 'Nhập câu trả lời…' : 'Nhập tin nhắn…';
    };

    const toLiveMode = () => {
        if (mode === 'live') return;
        mode = 'live';
        openVia = 'live';
        // Staff → hộp thư hỗ trợ (list hội thoại); user thường → thread của mình
        staffInbox = staffUser;
        if (staffInbox) { staffWallet = null; msgs = []; lastAt = 0; convos = []; }
        applyModeUI();
        setAuthUI(true);
        statusEl.textContent = 'Đang kết nối hỗ trợ viên…';
        // báo nhẹ trong khung chat để user biết đã chuyển kênh
        // (staff vào hộp thư hỗ trợ — không cần thông báo này)
        if (!staffUser) pushLocal('bot-local', 'Bạn đang chat với hỗ trợ viên — tin nhắn sẽ được đội ngũ hỗ trợ trả lời.');
    };

    const openPanel = async (via) => {
        // Nút 🎧 luôn mở kênh người thật. Với staff → hộp thư hỗ trợ
        // (danh sách hội thoại trong widget). Nút 🤖 mở chế độ bot CHỪA KHI
        // đã có hội thoại thật (tin nhắn từ server) — lúc đó tiếp tục kênh live.
        // hasThread chỉ áp cho user thường — staff có thread trong hộp thư
        // vẫn phải mở được 🤖 bot bình thường
        const hasThread = !staffUser && msgs.some(m => m.from === 'them' || m.from === 'user');
        if (via === 'live' || hasThread) {
            toLiveMode(); // staff → hộp thư; user thường → thread của mình
            // Mở lại panel → luôn về danh sách hội thoại (không nhớ thread cũ)
            if (staffInbox) { staffWallet = null; msgs = []; lastAt = 0; convos = []; }
        } else { mode = 'bot'; openVia = 'bot'; staffInbox = false; staffWallet = null; applyModeUI(); }
        open = true;
        panel.classList.remove('hidden');
        setAuthUI(tokenValid());
        await refresh(true);
        if (!pollTimer) pollTimer = setInterval(() => { if (open) refresh(); }, POLL_MS);
        input.focus();
    };
    const closePanel = () => {
        open = false;
        panel.classList.add('hidden');
        fabs.forEach(f => f.classList.remove('chat-fab-open'));
        if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    };

    fabLive.addEventListener('click', () => {
        // Staff bấm 🎧 → hộp thư hỗ trợ NGAY trong widget (danh sách hội thoại
        // → chọn ví → trả lời), không rời trang. User thường → panel chat live.
        open ? closePanel() : openPanel('live');
    });
    fabBot.addEventListener('click', () => open ? closePanel() : openPanel('bot'));
    document.getElementById('chat-close').addEventListener('click', closePanel);
    escBtn.addEventListener('click', () => {
        // Báo admin/quản lý biết user muốn gặp người — server tạo notification
        const t = input.value.trim();
        api('/chat/escalate', { method: 'POST', body: JSON.stringify(t ? { text: t } : {}) }).catch(() => {});
        toLiveMode();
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
        // (tra cứu tài liệu + Gemini) → bí thì chuyển sang chat người thật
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
            toLiveMode(); // FAQ bảo gặp admin / AI bí / API lỗi → kênh người thật
        }

        // Staff đang ở danh sách hội thoại (chưa chọn ai) → không có gì để gửi
        if (staffInbox && !staffWallet) return;

        // Staff trả lời trong thread của 1 ví user → gửi kèm toWallet
        if (staffInbox && staffWallet) {
            sending = true;
            try {
                const res = await api('/chat/messages', {
                    method: 'POST',
                    body: JSON.stringify({ text, toWallet: staffWallet })
                });
                msgs.push(res.message);
                lastAt = Math.max(Number(res.message.at) || 0, lastAt);
                input.value = '';
                renderMsgs();
                pollUnread(); // cập nhật badge ngay sau khi trả lời
            } catch (e) {
                statusEl.textContent = e.message || 'Gửi thất bại';
            } finally { sending = false; }
            return;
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

    // Lần đầu có JWT hợp lệ → probe staff 1 lần
    setInterval(() => { if (tokenValid() && !staffProbed) probeStaff(); }, 2000);

    // Probe vai trò ví 1 lần/phiên → chọn bộ chip gợi ý phù hợp
    // (QUẢN LÝ/ADMIN thấy thêm câu hỏi quản trị; user/viewer chỉ thấy câu
    // hỏi họ thực sự dùng được). Role lấy từ /wallets/me — không có trong JWT.
    const probeRole = async () => {
        if (roleProbed) return;
        roleProbed = true;
        try {
            const me = await api('/wallets/me');
            const role = me && me.role;
            const next = role === 'ADMIN' || role === 'QUẢN LÝ' ? FAQ_CHIPS_STAFF
                : role === 'NGƯỜI XEM' ? FAQ_CHIPS_VIEWER : FAQ_CHIPS_BASIC;
            if (next !== chipSet) {
                chipSet = next;
                if (open && !msgs.length && mode === 'bot') renderMsgs(); // cập nhật chip ngay
            }
        } catch { /* lỗi mạng → giữ bộ basic */ }
    };
    setInterval(() => { if (tokenValid() && !roleProbed) probeRole(); }, 2500);

    // Đổi ví/đăng xuất trong tab → reset state, poll lại từ đầu
    window.addEventListener('storage', (e) => {
        if (e.key === 'bdi_jwt' || e.key === 'bdi_addr') { msgs = []; lastAt = 0; mode = 'bot'; openVia = 'bot'; staffInbox = false; staffWallet = null; convos = []; if (open) refresh(true); }
    });
}

if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initChatWidget);
    else initChatWidget();
}

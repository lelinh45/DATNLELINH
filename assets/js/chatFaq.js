// =====================================================================
// FAQ CHO WIDGET HỖ TRỢ — bot trả lời nhanh các câu hỏi thường gặp.
// matchFaq(text) → string câu trả lời, hoặc null nếu không khớp
// (null = chuyển sang chat thật với admin).
// =====================================================================

export const FAQ_CHIPS = [
    'Cách tải tài liệu lên hệ thống?',
    'Làm sao xác thực một file?',
    'Ví của tôi bị khóa thì sao?',
    'Tôi đổi ví / đăng nhập ví khác',
    'Tài liệu bị thu hồi thì thế nào?',
    'Gặp hỗ trợ viên'
];

const FAQ = [
    {
        keys: ['tải', 'upload', 'đóng dấu', 'nộp', 'thêm tài liệu', 'cách up'],
        a: 'Vào mục "Đóng Dấu & IPFS" trên menu → kéo-thả hoặc chọn file (tối đa theo giới hạn hệ thống) → hệ thống tự động: mã hóa AES-256 → lưu lên IPFS → ghi hash lên blockchain Sepolia. Chờ giao dịch xác nhận là xong.'
    },
    {
        keys: ['xác thực', 'verify', 'kiểm tra', 'toàn vẹn', 'giả mạo', 'nguyên bản'],
        a: 'Dùng mục "Xác Thực Toàn Vẹn" trong app, hoặc vào trang /verify cho khách không cần tài khoản. Tải file cần kiểm tra lên — hệ thống băm file, đối chiếu hash trên blockchain và kiểm tra chữ ký/Gemini forensic, rồi báo KẾT QUẢ.'
    },
    {
        keys: ['khóa', 'khoá', 'revoke', 'thu hồi quyền', 'mất quyền', 'bị chặn'],
        a: 'Ví bị khóa chỉ admin mới mở lại được — hãy chat với hỗ trợ viên để được kiểm tra. Nếu ví đang "chờ duyệt", bạn chỉ cần chờ admin phê duyệt thiết bị; được duyệt hệ thống tự mở khóa, không cần đăng nhập lại.'
    },
    {
        keys: ['đổi ví', 'ví khác', 'đăng nhập', 'metamask', 'connect', 'chuyển ví'],
        a: 'Bấm "Kết nối MetaMask" ở màn đăng nhập và chọn đúng ví đã được admin cấp quyền. Mỗi ví chỉ gắn với 1 tài khoản — đổi ví là đổi danh tính, dữ liệu vẫn tra được theo địa chỉ ví trên blockchain.'
    },
    {
        keys: ['thu hồi', 'hủy', 'revoke', 'hủy bỏ', 'xóa tài liệu', 'expired', 'hết hạn'],
        a: 'Tài liệu bị thu hồi (bởi Admin/Quản lý) sẽ mất hiệu lực: khi xác thực file đó hệ thống báo "ĐÃ BỊ THU HỒI" kèm lý do. Danh sách đầy đủ nằm ở mục "Danh Sách Hủy Bỏ".'
    },
    {
        keys: ['ipfs', 'lưu trữ', 'pinata', 'phân tán', 'mất file'],
        a: 'IPFS là mạng lưu trữ phân tán — file được mã hóa AES-256 trước khi upload nên IPFS chỉ giữ bản mã hóa, không đọc được nội dung. Hash file gốc được neo trên blockchain nên không thể giả mạo.'
    },
    {
        keys: ['admin', 'nhân viên', 'người thật', 'gặp người', 'hỗ trợ viên', 'liên hệ'],
        a: null // chip "Gặp hỗ trợ viên" xử lý riêng — trả null để chuyển sang chat admin
    }
];

const norm = (s) => String(s || '').toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '') // bo dau tieng Viet de match linh hoat
    .replace(/đ/g, 'd');

// Trả về { answer } nếu khớp FAQ, { escalate: true } nếu user muốn gặp admin,
// hoặc null nếu không rõ → caller quyết định fallback.
export function matchFaq(text) {
    const t = norm(text);
    if (!t) return null;
    for (const f of FAQ) {
        if (f.keys.some(k => t.includes(norm(k)))) {
            return f.a === null ? { escalate: true } : { answer: f.a };
        }
    }
    return null;
}

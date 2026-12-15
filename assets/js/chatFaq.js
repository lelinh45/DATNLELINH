// =====================================================================
// FAQ CHO WIDGET HỖ TRỢ — bot trả lời nhanh các câu hỏi thường gặp.
// matchFaq(text) → string câu trả lời, hoặc null nếu không khớp
// (null = chuyển sang chat thật với admin / hỏi bot AI).
// Thứ tự FAQ[] quan trọng: mục cụ thể đặt TRƯỚC, mục chung (escalate)
// đặt cuối — matchFaq duyệt tuần tự, khớp đầu tiên thắng.
// =====================================================================

// Chip gợi ý theo vai trò: BASIC cho mọi user (kể cả NGƯỜI XEM chỉ-đọc),
// STAFF chỉ thêm cho QUẢN LÝ/ADMIN — câu hỏi quản trị user thường không
// dùng được nên không đưa ra gợi ý.
export const FAQ_CHIPS_BASIC = [
    'Cách tải tài liệu lên hệ thống?',
    'Làm sao xác thực một file?',
    'Xem sổ cái / lịch sử tài liệu ở đâu?',
    'Tài liệu của tôi bị thu hồi thì sao?',
    'Giới hạn dung lượng file là bao nhiêu?',
    'Ví của tôi bị khóa thì sao?',
    'Tôi đổi ví / đăng nhập ví khác',
    'Gặp hỗ trợ viên'
];

// NGƯỜI XEM chỉ đọc — không upload/quản trị được nên bộ chip riêng,
// bỏ các câu hỏi thao tác (tải file, dung lượng...)
export const FAQ_CHIPS_VIEWER = [
    'Làm sao xác thực một file?',
    'Xem sổ cái / lịch sử tài liệu ở đâu?',
    'Tài liệu bị thu hồi thì sao?',
    'Tôi đổi ví / đăng nhập ví khác',
    'Ví của tôi bị khóa thì sao?',
    'Gặp hỗ trợ viên'
];

export const FAQ_CHIPS_STAFF = [
    ...FAQ_CHIPS_BASIC.slice(0, -1), // bỏ chip escalate, thêm nhóm quản trị rồi nối lại cuối
    'Các vai trò & phân quyền trong hệ thống?',
    'Tổ chức muốn tích hợp API key?',
    'Tài liệu có phiên bản, hết hạn không?',
    'Tài liệu cần nhiều chữ ký?',
    'Quản lý phiên đăng nhập thiết bị?',
    'Thông báo hệ thống ở đâu?',
    'Tải chứng nhận PDF?',
    'Trang tổng quan có gì?',
    'Gặp hỗ trợ viên'
];

export const FAQ_CHIPS = FAQ_CHIPS_BASIC; // fallback nếu chưa biết role

const FAQ = [
    {
        keys: ['tải', 'upload', 'đóng dấu', 'nộp', 'thêm tài liệu', 'cách up'],
        a: 'Vào mục "Đóng Dấu & IPFS" trên menu → kéo-thả hoặc chọn file → hệ thống tự động: mã hóa AES-256 → lưu lên IPFS → ghi hash lên blockchain Sepolia. Chờ giao dịch xác nhận là xong.'
    },
    {
        keys: ['xác thực', 'verify', 'kiểm tra', 'toàn vẹn', 'giả mạo', 'nguyên bản', 'không cần tài khoản', 'trang verify'],
        a: 'Dùng mục "Xác Thực Toàn Vẹn" trong app, hoặc vào trang /verify — khách hàng KHÔNG cần tài khoản vẫn xác thực được. Tải file cần kiểm tra lên: hệ thống băm file, đối chiếu hash trên blockchain và kiểm tra chữ ký/Gemini forensic rồi báo KẾT QUẢ.'
    },
    {
        keys: ['sổ cái', 'so cai', 'lịch sử', 'history', 'danh sách tài liệu', 'tra cứu tài liệu', 'hồ sơ'],
        a: 'Mục "Sổ Cái Blockchain" trên menu liệt kê toàn bộ tài liệu đã đóng dấu: ID, hash, ví upload, thời gian, trạng thái. Có ô tìm kiếm — gõ tên file để lọc mờ, hoặc dán địa chỉ ví 0x... để lọc chính xác theo người upload. Bên dưới còn có tab "Tài liệu đối tác (API key)".'
    },
    {
        keys: ['api key', 'api keys', 'api-key', 'apikey', 'đối tác', 'partner', 'tích hợp', 'organization', 'org'],
        a: 'Tổ chức đối tác tích hợp qua API Key (header x-api-key) tại trang /partner — không cần MetaMask. ADMIN tạo key trong mục "Quản Lý API Keys", gán cho tổ chức, theo dõi lượt dùng và thu hồi bất cứ lúc nào. Đối tác upload/xác thực qua REST API /api/v1.'
    },
    {
        keys: ['vai trò', 'phân quyền', 'quyền hạn', 'role', 'nhập liệu', 'người xem', 'quản lý'],
        a: 'Hệ thống có 4 cấp ví: ADMIN (toàn quyền), QUẢN LÝ (duyệt ví, thu hồi, quản lý hỗ trợ), NHẬP LIỆU (upload tài liệu), NGƯỜI XEM (chỉ đọc/xác thực). Ví mới đăng nhập sẽ "chờ duyệt" cho tới khi ADMIN cấp quyền — theo dõi ở khay "Ví chờ cấp quyền" trên header.'
    },
    {
        keys: ['phiên bản', 'phien ban', 'version', 'bản mới', 'sửa tài liệu', 'cập nhật file'],
        a: 'Tài liệu có versioning: upload lại cùng nội dung sẽ tạo bản mới thay thế bản cũ — hệ thống ghi nhận quan hệ "supersededBy" để truy vết lineage. Khi verify file cũ, hệ thống cảnh báo đó là bản đã bị thay thế.'
    },
    {
        keys: ['hết hạn', 'het han', 'expiry', 'thời hạn', 'hiệu lực', 'expires'],
        a: 'Tài liệu có thể đặt hạn hiệu lực (expiresAt) ngay khi upload — hết hạn thì trạng thái chuyển "HẾT HẠN" và không còn hiệu lực xác thực. Kiểm tra trạng thái từng file trong Sổ Cái hoặc hỏi bot kèm tên file.'
    },
    {
        keys: ['multi', 'chữ ký', 'chu ky', 'ký nhiều', 'nhiều chữ ký', 'multisig'],
        a: 'Contract hỗ trợ multi-signature EIP-712: tài liệu quan trọng có thể yêu cầu N chữ ký từ các ví được ủy quyền mới đóng dấu được — tăng tính minh bạch cho quyết định tập thể.'
    },
    {
        keys: ['dung lượng', 'dung luong', 'kích thước', 'kich thuoc', 'mb', '50mb', 'giới hạn file'],
        a: 'Giới hạn tối đa 50MB/file (PDF, DOCX, PNG, JPG, TXT). Mỗi ví có hạn mức dung lượng lưu trữ riêng — xem mức đã dùng trong bảng phân quyền ví (cột Dung lượng) hoặc modal "Chi Tiết Tài Liệu Của Ví".'
    },
    {
        keys: ['thiết bị', 'thiet bi', 'đăng nhập nhiều', 'dang nhap nhieu', 'session', 'device', 'đăng xuất'],
        a: 'Mỗi ví có thể đăng nhập nhiều thiết bị, nhưng thiết bị MỚI phải được thiết bị cũ duyệt (hoặc OTP email nếu không còn thiết bị nào). Quản lý phiên đăng nhập trong chuông thông báo → mục "Thiết bị đang đăng nhập" → Thu hồi.'
    },
    {
        keys: ['thông báo', 'thong bao', 'chuông', 'notification', 'cảnh báo'],
        a: 'Biểu tượng chuông 🔔 trên header gom mọi thông báo: phiên đăng nhập mới, ví chờ duyệt, yêu cầu hỗ trợ, sự kiện hệ thống. Bấm để xem; nút "Đánh dấu đã đọc" để dọn nhanh.'
    },
    {
        keys: ['chứng nhận', 'cert', 'biên nhận', 'certificate', 'giấy chứng nhận'],
        a: 'Sau khi xác thực thành công, hệ thống xuất được Chứng nhận toàn vẹn (PDF) chứa docId, hash SHA-256, CID IPFS, ví ký và mã QR tra cứu — dùng làm bằng chứng đối chiếu ngoài hệ thống.'
    },
    {
        keys: ['dashboard', 'tổng quan', 'thong ke', 'biểu đồ', 'thống kê'],
        a: 'Tab "Tổng Quan" hiển thị KPI on-chain (tài liệu hiệu lực/đã đóng dấu/thu hồi/số ví), biểu đồ đóng dấu theo thời gian (có lịch chọn khoảng ngày), hoạt động gần đây và tình trạng hệ thống. ADMIN thấy thêm hàng KPI quản trị.'
    },
    {
        keys: ['ipfs', 'lưu trữ', 'pinata', 'phân tán', 'mất file'],
        a: 'IPFS là mạng lưu trữ phân tán — file được mã hóa AES-256 trước khi upload nên IPFS chỉ giữ bản mã hóa, không đọc được nội dung. Hash file gốc được neo trên blockchain nên không thể giả mạo.'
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
        keys: ['thu hồi', 'hủy', 'revoke', 'hủy bỏ', 'xóa tài liệu'],
        a: 'Tài liệu bị thu hồi (bởi Admin/Quản lý) sẽ mất hiệu lực: khi xác thực file đó hệ thống báo "ĐÃ BỊ THU HỒI" kèm lý do. Danh sách đầy đủ nằm ở mục "Danh Sách Hủy Bỏ" (tab Kho tài liệu đã thu hồi).'
    },
    {
        keys: ['admin', 'nhân viên', 'người thật', 'gặp người', 'hỗ trợ viên', 'liên hệ'],
        a: null // chip "Gặp hỗ trợ viên" xử lý riêng — trả null để chuyển sang chat admin
    }
];

const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Khớp theo ranh giới từ — tránh 'tải' ăn theo 'tài liệu'
const hasWord = (hay, needle) =>
    new RegExp(`(?<![\\p{L}\\p{N}])${escRe(needle)}(?![\\p{L}\\p{N}])`, 'u').test(hay);

// Match trên chữ CÓ DẤU — cố tình KHÔNG bỏ dấu: 'tải' (upload) và 'tài'
// (tài liệu) normalize về cùng 'tai' nên khử dấu sẽ va chạm. Câu gõ không
// dấu đơn giản là trượt FAQ → rơi xuống bot AI vẫn trả lời được.
export function matchFaq(text) {
    const raw = String(text || '').toLowerCase().trim();
    if (!raw) return null;
    for (const f of FAQ) {
        for (const k of f.keys) {
            if (hasWord(raw, k.toLowerCase())) {
                return f.a === null ? { escalate: true } : { answer: f.a };
            }
        }
    }
    return null;
}

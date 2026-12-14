import mongoose from 'mongoose';

// Tin nhắn chat hỗ trợ user ↔ admin.
// wallet = ví CHỦ HỘI THOẠI — luôn là ví user (admin reply ghi from='admin' vào
// hội thoại của user đó). readAt=null nghĩa là phía đối diện chưa đọc.
const supportMessageSchema = new mongoose.Schema({
    wallet: { type: String, required: true, index: true }, // lowercase
    from: { type: String, enum: ['user', 'admin'], required: true },
    text: { type: String, required: true, maxlength: 2000 },
    readAt: { type: Number, default: null },
    createdAt: { type: Number, default: Date.now }
});
supportMessageSchema.index({ wallet: 1, createdAt: 1 });

export default mongoose.model('SupportMessage', supportMessageSchema);

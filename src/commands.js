// ============================================================
// COMMANDS — Command registry pattern
// Refactored from if/else chain into Map-based registry.
// ZERO behavioral changes — same commands, same logic.
// ============================================================

const config = require('../config');
const G = require('./games/index');
const { handleTTS } = require('./tts');
const { getWeather } = require('./weather');
const { getConcept } = require('./wiki');
const fun = require('./fun');

// Bình chọn đang mở theo thread: threadId -> { question, options[], votes{userId:idx}, by }
const polls = new Map();

function renderPoll(poll, final) {
  const counts = poll.options.map(() => 0);
  for (const v of Object.values(poll.votes)) counts[v] = (counts[v] || 0) + 1;
  const total = Object.keys(poll.votes).length;
  let m = `${final ? '📊 KẾT QUẢ' : '🗳️'} ${poll.question}\n\n`;
  poll.options.forEach((o, i) => {
    const n = counts[i];
    const pct = total ? Math.round((n / total) * 100) : 0;
    const filled = Math.round(pct / 10);
    const bar = '█'.repeat(filled) + '░'.repeat(10 - filled);
    m += `${i + 1}. ${o}\n   ${bar} ${n} (${pct}%)\n`;
  });
  m += `\nTổng: ${total} phiếu`;
  if (final) m += ' — Đã đóng.';
  return m;
}

function isAdmin(senderId) {
  return config.admins.some(a => a === senderId);
}

// Resolve target: co the la @ten hoac ID truc tiep
// Tra ve { id, displayName } hoac null
function resolveTarget(input) {
  if (!input) return null;
  const cleaned = input.replace(/^@/, '').trim();
  if (!cleaned) return null;

  // Neu la so (Facebook ID)
  if (/^\d{5,}$/.test(cleaned)) {
    const name = G.economy.getDisplayName(cleaned);
    return { id: cleaned, displayName: name };
  }

  // Neu la ten -> tim trong registry
  const id = G.economy.findIdByName(cleaned);
  if (id) {
    return { id, displayName: cleaned };
  }

  // Khong tim thay
  return null;
}

// ============================================================
// COMMAND REGISTRY
// Each entry: { handler, admin, aliases }
// handler(args, ctx) -> string | null
// ============================================================
const registry = new Map();

function register(name, opts) {
  registry.set(name, opts);
  if (opts.aliases) {
    for (const alias of opts.aliases) {
      registry.set(alias, { ...opts, _aliasOf: name });
    }
  }
}

// ─── ADMIN COMMANDS ────────────────────────────────────
register('setrule', {
  admin: true,
  handler: (args) => {
    const m = args.match(/^(\S+)\s+(.+)$/);
    if (!m) return '/setrule <từ khóa> <câu trả lời>';
    config.setRule(m[1], m[2]);
    return `Quy tắc: "${m[1]}" -> "${m[2]}"`;
  },
});

register('delrule', {
  admin: true,
  handler: (args) => {
    if (!args) return '/delrule <từ khóa>';
    config.deleteRule(args.trim());
    return `Đã xóa quy tắc: "${args.trim()}"`;
  },
});

register('rules', {
  admin: true,
  handler: () => {
    const r = config.rules;
    const e = Object.entries(r);
    if (!e.length) return 'Chưa có quy tắc tự trả lời!';
    return 'QUY TẮC TỰ TRẢ LỜI\n' + e.map(([t, r], i) => `${i + 1}. "${t}" -> "${r}"`).join('\n');
  },
});

register('addadmin', {
  admin: true,
  handler: (args) => {
    if (!args) return '/addadmin @tên hoặc /addadmin ID';
    const target = resolveTarget(args.trim());
    if (!target) return `Không tìm thấy người dùng "${args.trim()}"! Họ cần tương tác với bot trước.`;
    config.addAdmin(target.id);
    return `Đã thêm quản trị viên: ${target.displayName} (${target.id})`;
  },
});

register('removeadmin', {
  admin: true,
  handler: (args) => {
    if (!args) return '/removeadmin @tên hoặc /removeadmin ID';
    const target = resolveTarget(args.trim());
    if (!target) return `Không tìm thấy người dùng "${args.trim()}"!`;
    config.removeAdmin(target.id);
    return `Đã gỡ quản trị viên: ${target.displayName} (${target.id})`;
  },
});

register('admins', {
  admin: true,
  handler: () => {
    const l = config.admins;
    if (!l.length) return 'Chưa có quản trị viên!';
    return 'QUẢN TRỊ VIÊN\n' + l.map((id, i) => {
      const name = G.economy.getDisplayName(id);
      return `${i + 1}. ${name} (${id})`;
    }).join('\n');
  },
});

register('shutdown', {
  admin: true,
  handler: () => { setTimeout(() => process.exit(0), 1000); return 'Bot đang tắt…'; },
});

register('say', {
  admin: true,
  handler: (args) => args || '/say <nội dung>',
});

register('status', {
  admin: true,
  handler: () => {
    const u = process.uptime();
    return `TRẠNG THÁI\nThời gian hoạt động: ${Math.floor(u/3600)}h ${Math.floor((u%3600)/60)}m\nQuy tắc: ${Object.keys(config.rules).length}\nQuản trị viên: ${config.admins.length}\nNgười chơi: ${Object.keys(G.economy.players).length}`;
  },
});

register('addxu', {
  admin: true,
  handler: (args) => {
    if (!args) return '/addxu @tên <số xu>\nVí dụ: /addxu @Nguyễn Duy 1000';

    const trimmed = args.trim();
    const nameFirst = trimmed.match(/^@?(.+?)\s+(\d+)$/);
    const moneyFirst = trimmed.match(/^(\d+)\s+@?(.+)$/);

    let targetStr = '';
    let amount = 0;

    if (nameFirst) {
      targetStr = nameFirst[1];
      amount = parseInt(nameFirst[2]);
    } else if (moneyFirst) {
      amount = parseInt(moneyFirst[1]);
      targetStr = moneyFirst[2];
    } else {
      return 'Cú pháp: /addxu @tên <số xu>';
    }

    const target = resolveTarget(targetStr);
    if (!target) return `Không tìm thấy người dùng "${targetStr}"! Họ cần tương tác với bot trước.`;

    G.economy.addXu(target.id, amount);
    return `+${amount} xu cho ${target.displayName} (${target.id})`;
  },
});

register('setxu', {
  admin: true,
  handler: (args) => {
    if (!args) return '/setxu @tên <số xu>';
    const trimmed = args.trim();
    const nameFirst = trimmed.match(/^@?(.+?)\s+(\d+)$/);
    if (!nameFirst) return 'Cú pháp: /setxu @tên <số xu>';

    const target = resolveTarget(nameFirst[1]);
    if (!target) return `Không tìm thấy người dùng "${nameFirst[1]}"!`;

    const amount = parseInt(nameFirst[2]);
    const p = G.economy.getPlayer(target.id);
    p.xu = amount;
    G.economy._save();
    return `Đã đặt số dư ví của ${target.displayName} thành ${amount} xu.`;
  },
});

// ─── USER COMMANDS ─────────────────────────────────────

register('help', {
  aliases: ['menu', 'lenh', 'giupdo'],
  handler: (args, ctx) => {
    const topic = (args || '').trim().toLowerCase();

    // /help <game> - chi tiet tung game
    const gameHelp = {
      xoso: '🎰 XỔ SỐ\n\n' +
        'Nhiều người cùng chơi, một người thắng!\n\n' +
        'Cách chơi\n' +
        '1. /xoso <xu> - Bắt đầu xổ số hoặc tham gia\n' +
        '2. Người khác gõ /xoso <xu> để tham gia\n' +
        '3. Tự kết thúc sau 60 giây\n' +
        '4. /xoso end - Người mở ván kết thúc sớm\n\n' +
        'Luật chơi\n' +
        '- Cược tối thiểu: 10 xu\n' +
        '- Cần ít nhất 2 người chơi\n' +
        '- Nhà cái lấy 2% tiền cược\n' +
        '- Chọn ngẫu nhiên một người thắng quỹ thưởng\n\n' +
        'Ví dụ: /xoso 500 (đặt 500 xu)',
      xs: null, // redirect
      wordle: '📝 WORDLE\n\n' +
        '/wordle - Bắt đầu ván\n' +
        'Đoán từ tiếng Anh có 5 chữ cái trong 6 lượt.\n' +
        '🟩 = Đúng vị trí | 🟨 = Sai vị trí | ⬛ = Không có trong từ',
      blackjack: '🃏 XÌ DÁCH\n\n' +
        '/blackjack [xu] - Bắt đầu (mặc định 50 xu)\n' +
        'Gõ "hit" để rút bài, "stand" để dừng.\n' +
        'Ai gần 21 điểm nhất sẽ thắng!',
      bj: null,
      taixiu: '🎲 TÀI XỈU\n\n' +
        '/taixiu <t/x> [xu] - Đặt cược\n' +
        't = tài (11–18), x = xỉu (3–10)\n' +
        'Ví dụ: /taixiu t 200',
      tx: null,
      baucua: '🦀 BẦU CUA\n\n' +
        '/baucua <con vật> [xu] - Đặt cược\n' +
        'Chọn con vật bằng một mã sau: bau/cua/tom/ca/ga/nai\n' +
        'Ví dụ: /baucua cua 100',
      bc: null,
      slots: '🎰 MÁY QUAY\n\n' +
        '/slots [xu] - Quay (mặc định 50 xu)\n' +
        'Ba hình giống nhau sẽ trúng thưởng lớn!',
      rps: '✊ OẲN TÙ TÌ\n\n' +
        '/rps <k/b/bao> [xu] - Chơi\n' +
        'k = kéo, b = búa, bao = bao\n' +
        'Ví dụ: /rps k 100',
      duel: '⚔️ THÁCH ĐẤU\n\n' +
        '/duel @tên <xu> - Thách đấu\n' +
        'Đối thủ gõ /accept để chấp nhận\n' +
        '/decline - Từ chối thách đấu\n\n' +
        'Luật chơi\n' +
        '- Mỗi người được chia một lá bài\n' +
        '- Ai có lá bài lớn hơn sẽ thắng\n' +
        '- Nhà cái lấy 2%\n' +
        '- Tự hủy sau 60 giây nếu đối thủ chưa chấp nhận',
      coinflip: '🪙 ĐẤU TUNG ĐỒNG XU\n\n' +
        '/cf @tên <xu> - Thách đấu tung đồng xu\n' +
        'Đối thủ gõ /accept để chấp nhận\n' +
        '/decline - Từ chối\n\n' +
        'Luật chơi\n' +
        '- Xác suất sấp hoặc ngửa đều là 50%\n' +
        '- Nhà cái lấy 2%\n' +
        'Ví dụ: /cf @Nguyễn Duy 200',
      cf: null,
      rob: '🔫 CƯỚP XU\n\n' +
        '/rob @tên hoặc /rob <ID> để cướp xu\n\n' +
        'Luật chơi\n' +
        '- 30% thành công, lấy 10–40% số xu của đối phương\n' +
        '- 70% bị bắt, mất 20–40% số xu của mình để nộp phạt\n' +
        '- Người bị cướp nhận 50% tiền phạt để bồi thường\n' +
        '- Chờ 5 phút giữa hai lượt cướp\n' +
        '- Cần ít nhất 50 xu để đi cướp',
      cuop: null,
    };

    // Redirect aliases
    if (topic === 'xs') return gameHelp.xoso;
    if (topic === 'bj') return gameHelp.blackjack;
    if (topic === 'tx') return gameHelp.taixiu;
    if (topic === 'bc') return gameHelp.baucua;
    if (topic === 'cuop' || topic === 'cướp') return gameHelp.rob;
    if (gameHelp[topic]) return gameHelp[topic];

    // /help (tổng quát)
    let msg = '📖 LỆNH BOT:\n\n';
    msg += '--- Chung ---\n';
    msg += '/help /ping /myid\n';
    msg += '/chat <lời nhắn> - Trò chuyện với Miku\n';
    msg += '/code <mô tả> - Miku viết code\n';
    msg += '/tts <chữ> - Đọc thành giọng nói\n\n';

    msg += '--- Kinh Tế ---\n';
    msg += '/daily /checkin - Nhận thưởng hằng ngày\n';
    msg += '/work - Đi làm kiếm xu\n';
    msg += '/profile /balance - Xem hồ sơ, số dư\n';
    msg += '/deposit /withdraw - Gửi/rút ngân hàng\n';
    msg += '/transfer @tên <xu> - Chuyển xu\n';
    msg += '/top /bxh /leaderboard - Bảng xếp hạng tài sản\n';
    msg += '/robbank - Cướp ngân hàng (rủi ro)\n\n';

    msg += '--- Thú Cưng (OwO) ---\n';
    msg += '/hunt - Đi săn bắt thú vào sở thú\n';
    msg += '/zoo - Xem sở thú của bạn\n';
    msg += '/team - Lập đội hình chiến đấu\n';
    msg += '/battle @tên - Đấu thú với người khác\n';
    msg += '/weapons /wequip /wremove - Vũ khí\n';
    msg += '/gems /gemequip /gemremove - Đá quý\n';
    msg += '/crates /open <id> - Mở rương đồ\n';
    msg += '/zsell <id> - Bán thú\n';
    msg += '/halbum - Bộ sưu tập thú\n\n';

    msg += '--- Trò chơi may rủi ---\n';
    msg += '/wordle - Đoán chữ tiếng Anh\n';
    msg += '/blackjack [xu] - Xì dách\n';
    msg += '/taixiu <t/x> [xu] - Tài xỉu\n';
    msg += '/baucua <con vật> [xu] - Bầu cua\n';
    msg += '/slots [xu] - Máy quay\n';
    msg += '/rps <k/b/bao> [xu] - Oẳn tù tì\n';
    msg += '/xoso [xu] - Xổ số (nhiều người)\n';
    msg += '/duel @tên [xu] - Thách đấu đánh bài\n';
    msg += '/cf @tên [xu] - Đấu tung đồng xu\n';
    msg += '/rob @tên - Cướp xu người khác\n';
    msg += '/accept /decline - Nhận/từ chối thách đấu\n\n';

    msg += '--- Tiện Ích ---\n';
    msg += '/thoitiet <thành phố> - Xem thời tiết\n';
    msg += '/khainiem <từ khoá> - Tra Wikipedia\n';
    msg += '/dich <chữ> - Dịch ngôn ngữ\n';
    msg += '/hoi <câu hỏi> - Hỏi Miku kiến thức\n';
    msg += '/tomtat [n] - Tóm tắt hội thoại gần đây\n';
    msg += '/calc <phép tính> - Máy tính\n';
    msg += '/chon A | B | C - Chọn ngẫu nhiên\n';
    msg += '/random [min max] - Số ngẫu nhiên\n';
    msg += '/vote Câu hỏi? | A | B - Bình chọn\n';
    msg += '/avatar [@tên] - Lấy ảnh đại diện\n\n';

    msg += '--- Xã Hội & Vui ---\n';
    msg += '/marry @tên - Cầu hôn  •  /divorce - Ly hôn\n';
    msg += '/ghepdoi @A @B - Đo độ hợp nhau\n';
    msg += '/choc @tên - Chọc nghẹo  •  /thinh - Thả thính\n';
    msg += '/roast @tên - Cà khịa (Miku)\n';
    msg += '/khen @tên - Khen ngợi (Miku)\n';
    msg += '/tarot - Bói bài tarot (Miku)\n';
    msg += '💬 Gắn thẻ @Bot trong nhóm để trò chuyện với Miku\n\n';

    msg += '--- Khác ---\n';
    msg += '/dice /flip /d20 - Xúc xắc, tung xu\n';
    msg += '/8ball <câu hỏi> - Bói toán\n';
    msg += '/lucky /emoji /card /td - Vui vẻ\n';
    msg += '/clearchat - Xoá lịch sử Miku\n';
    msg += '/endgame - Kết thúc game đang chơi\n\n';

    if (ctx.isGroup) {
      msg += '💡 Trong nhóm: gõ lệnh bắt đầu bằng /  (Ví dụ: /daily)\n';
    }
    msg += 'Gõ /help <tên game> để xem chi tiết.\n';
    msg += 'Ví dụ: /help xoso, /help blackjack, /help rob\n';
    msg += '⚡ Lệnh viết tắt: /p /dl /lam /pf /z /gem /wd /ck /tt ...';

    if (isAdmin(ctx.senderId)) {
      msg += '\n\n--- Quản trị ---\n';
      msg += '/setrule /delrule /rules\n';
      msg += '/addadmin /removeadmin /admins\n';
      msg += '/say /status /shutdown\n';
      msg += '/addxu @tên <xu> /setxu @tên <xu>\n';
    }
    return msg;
  },
});

register('ping', {
  aliases: ['p'],
  handler: () => `Bot đang hoạt động! (${new Date().toLocaleTimeString('vi-VN')})`,
});

register('myid', {
  aliases: ['id'],
  handler: (a, ctx) => ctx.senderId
    ? `ID của bạn là ${ctx.senderId}\nTên ${ctx.sender}`
    : 'Chưa xác minh được ID người gửi. Bạn gửi lại /myid trong một tin riêng nhé.',
});

// ─── ECONOMY ───────────────────────────────────────────
register('daily', {
  aliases: ['dl'],
  handler: (a, ctx) => G.economy.daily(ctx.senderId),
});

register('checkin', {
  aliases: ['diemdanh', 'dd'],
  handler: (a, ctx) => G.misc.checkin(G.economy, ctx.senderId),
});

register('work', {
  aliases: ['lam', 'lamviec', 'w'],
  handler: (a, ctx) => G.economy.work(ctx.senderId),
});

register('profile', {
  aliases: ['pf', 'hoso', 'me'],
  handler: (a, ctx) => {
    if (a?.trim()) {
      const target = resolveTarget(a.trim());
      if (target) return G.economy.profile(target.id);
      return `Không tìm thấy người dùng "${a.trim()}"!`;
    }
    return G.economy.profile(ctx.senderId);
  },
});

register('balance', {
  aliases: ['bal'],
  handler: (a, ctx) => {
    const b = G.economy.getBalance(ctx.senderId);
    return `Ví: ${b.xu} xu\nNgân hàng: ${b.bank} xu\nTổng: ${b.total} xu`;
  },
});

register('deposit', {
  aliases: ['gui', 'nap'],
  handler: (a, ctx) => G.economy.deposit(ctx.senderId, a?.trim() || 'all'),
});

register('withdraw', {
  aliases: ['rut'],
  handler: (a, ctx) => G.economy.withdraw(ctx.senderId, a?.trim() || 'all'),
});

register('top', {
  aliases: ['bxh', 'leaderboard', 'lb'],
  handler: () => G.economy.top(),
});

register('transfer', {
  aliases: ['ck', 'chuyen', 'give'],
  handler: (a, ctx) => {
    if (!a) return 'Dùng /transfer @tên <số xu>\nVí dụ: /transfer @Nguyễn Duy 100';

    const args = a.trim();
    let targetStr = '';
    let amount = 0;

    const nameFirst = args.match(/^@?(.+?)\s+(\d+)$/);
    const moneyFirst = args.match(/^(\d+)\s+@?(.+)$/);

    if (nameFirst) {
      targetStr = nameFirst[1];
      amount = parseInt(nameFirst[2]);
    } else if (moneyFirst) {
      amount = parseInt(moneyFirst[1]);
      targetStr = moneyFirst[2];
    } else {
      return 'Cú pháp: /transfer @tên <số xu>';
    }

    const target = resolveTarget(targetStr);
    if (!target) return `Không tìm thấy người dùng "${targetStr}"! Họ cần tương tác với bot trước.`;

    if (target.id === ctx.senderId) return 'Bạn không thể chuyển xu cho chính mình!';

    return G.economy.transfer(ctx.senderId, target.id, amount);
  },
});

// ─── SESSION GAMES ─────────────────────────────────────
register('wordle', {
  aliases: ['wd'],
  handler: (a, ctx) => {
    if (G.hasActiveGame(ctx.threadId)) return 'Đang có ván chơi. Gõ /endgame để kết thúc ván hiện tại.';
    return G.wordle.start({ threadId: ctx.threadId, player: ctx.senderId, economy: G.economy, sessions: G.sessions });
  },
});

register('blackjack', {
  aliases: ['bj'],
  handler: (a, ctx) => {
    if (G.hasActiveGame(ctx.threadId)) return 'Đang có ván chơi. Gõ /endgame để kết thúc ván hiện tại.';
    return G.blackjack.start({ threadId: ctx.threadId, player: ctx.senderId, economy: G.economy, sessions: G.sessions }, a?.trim());
  },
});

// ─── INSTANT GAMES ─────────────────────────────────────
register('taixiu', {
  aliases: ['tx'],
  handler: (a, ctx) => {
    if (a && a.includes('@')) {
      const r = G.pvp.taixiuPvP({ player: ctx.senderId, economy: G.economy, threadId: ctx.threadId, sessions: G.sessions }, a.trim());
      if (r) return r;
    }
    return G.taixiu.play({ player: ctx.senderId, economy: G.economy }, a || '');
  },
});

register('baucua', {
  aliases: ['bc'],
  handler: (a, ctx) => {
    if (a && a.includes('@')) {
      const r = G.pvp.baucuaPvP({ player: ctx.senderId, economy: G.economy, threadId: ctx.threadId, sessions: G.sessions }, a.trim());
      if (r) return r;
    }
    return G.baucua.play({ player: ctx.senderId, economy: G.economy }, a || '');
  },
});

register('slots', {
  aliases: ['slot'],
  handler: (a, ctx) => {
    if (a && a.includes('@')) {
      const r = G.pvp.slotsPvP({ player: ctx.senderId, economy: G.economy, threadId: ctx.threadId, sessions: G.sessions }, a.trim());
      if (r) return r;
    }
    return G.slots.play({ player: ctx.senderId, economy: G.economy }, a?.trim());
  },
});

register('rps', {
  handler: (a, ctx) => {
    if (a && a.includes('@')) {
      const r = G.pvp.rpsPvP({ player: ctx.senderId, economy: G.economy, threadId: ctx.threadId, sessions: G.sessions }, a.trim());
      if (r) return r;
    }
    return G.rps.play({ player: ctx.senderId, economy: G.economy }, a || '');
  },
});

register('xoso', {
  aliases: ['xs'],
  handler: (a, ctx) => G.lottery.start({ player: ctx.senderId, economy: G.economy, threadId: ctx.threadId, sessions: G.sessions }, a?.trim()),
});

register('duel', {
  handler: (a, ctx) => G.pvp.duel({ player: ctx.senderId, economy: G.economy, threadId: ctx.threadId, sessions: G.sessions }, a?.trim()),
});

register('cf', {
  aliases: ['coinflip'],
  handler: (a, ctx) => G.pvp.coinflip({ player: ctx.senderId, economy: G.economy, threadId: ctx.threadId, sessions: G.sessions }, a?.trim()),
});

register('rob', {
  aliases: ['cuop', 'cướp'],
  handler: (a, ctx) => G.pvp.rob({ player: ctx.senderId, economy: G.economy }, ctx.robTargetId || a?.trim()),
});

register('robbank', {
  aliases: ['cuopnganhang', 'heist'],
  handler: (a, ctx) => {
    const r = G.economy.robBank(ctx.senderId);
    if (r.ok && r.jackpot)
      return `💰🎰 TRÚNG ĐỘC ĐẮC! Bạn đột nhập kho bạc và cuỗm ${r.stolen} xu (${r.pct}% của ${r.poolTotal} xu trong ngân hàng)!`;
    if (r.ok)
      return `💰 Cướp ngân hàng thành công!\n+${r.stolen} xu (từ tổng ${r.poolTotal} xu).`;
    if (r.caught)
      return `🚔 Bị bắt khi cướp ngân hàng!\nPhạt ${r.fine} xu (${r.pct}%). Còn ${r.xu} xu.`;
    return r.msg || 'Không cướp được!';
  },
});

register('accept', {
  handler: (a, ctx) => G.pvp.accept({ player: ctx.senderId, economy: G.economy, threadId: ctx.threadId, sessions: G.sessions }, a?.trim()),
});

register('decline', {
  handler: (a, ctx) => G.pvp.decline({ player: ctx.senderId, economy: G.economy, threadId: ctx.threadId, sessions: G.sessions }),
});

// ─── HUNTING (OwO) ─────────────────────────────────────
// /hunt bắt thú vào "zoo". Quản lý thú qua /zoo /team /battle /gems /weapons.
register('hunt', {
  aliases: ['h', 'san'],
  handler: (a, ctx) => G.hunt.hunt({ player: ctx.senderId, economy: G.economy }, a),
});

register('halbum', {
  aliases: ['album'],
  handler: (a, ctx) => G.hunt.huntAlbum({ player: ctx.senderId, economy: G.economy }),
});

// ─── ZOO / TEAM / GEMS / LOOTBOX / BATTLE ─────────────
register('zoo', {
  aliases: ['z', 'thu', 'sothu'],
  handler: (a, ctx) => G.zoo.zoo({ player: ctx.senderId, economy: G.economy }, a),
});

register('team', {
  aliases: ['doi', 'tm'],
  handler: (a, ctx) => G.zoo.team({ player: ctx.senderId, economy: G.economy }, a),
});

register('zsell', {
  aliases: ['banthu'],
  handler: (a, ctx) => G.zoo.zooSell({ player: ctx.senderId, economy: G.economy }, a),
});

register('wequip', {
  handler: (a, ctx) => G.zoo.weaponEquip({ player: ctx.senderId, economy: G.economy }, a),
});

register('wremove', {
  handler: (a, ctx) => G.zoo.weaponRemove({ player: ctx.senderId, economy: G.economy }, a),
});

register('weapons', {
  aliases: ['wp', 'vukhi'],
  handler: (a, ctx) => G.zoo.weapons({ player: ctx.senderId, economy: G.economy }),
});

register('gems', {
  aliases: ['gem', 'da'],
  handler: (a, ctx) => G.gems.gems({ player: ctx.senderId, economy: G.economy }),
});

register('gemequip', {
  handler: (a, ctx) => G.gems.gemEquip({ player: ctx.senderId, economy: G.economy }, a),
});

register('gemremove', {
  handler: (a, ctx) => G.gems.gemRemove({ player: ctx.senderId, economy: G.economy }, a),
});

register('open', {
  aliases: ['mo'],
  handler: (a, ctx) => G.lootbox.open({ player: ctx.senderId, economy: G.economy }, a),
});

register('crates', {
  aliases: ['crate', 'ruong'],
  handler: (a, ctx) => G.lootbox.crates({ player: ctx.senderId, economy: G.economy }),
});

register('battle', {
  aliases: ['pvp'],
  handler: (a, ctx) => G.battle.battle({ player: ctx.senderId, economy: G.economy, resolveTarget }, a),
});

// ─── MISC GAMES ────────────────────────────────────────
register('dice', {
  aliases: ['xucxac', 'roll'],
  handler: (a) => G.misc.dice(a),
});

register('flip', {
  aliases: ['tung'],
  handler: () => G.misc.flip(),
});

register('d20', {
  handler: () => G.misc.rollD20(),
});

register('8ball', {
  handler: (a) => G.misc.eightBall(a),
});

register('lucky', {
  handler: () => G.misc.lucky(),
});

register('td', {
  handler: (a) => G.misc.truthOrDare(a),
});

register('emoji', {
  handler: () => G.misc.emojiQuiz(),
});

register('card', {
  handler: () => G.misc.cardBattle(),
});

// ─── TIỆN ÍCH & XÃ HỘI ─────────────────────────────────
register('thoitiet', {
  aliases: ['weather', 'tt'],
  handler: (a) => getWeather(a || ''),   // async -> tra ve Promise<string>
});

register('khainiem', {
  aliases: ['wiki', 'kn', 'dinhnghia'],
  handler: (a) => getConcept(a || ''),   // async -> Promise<string>
});

register('choc', {
  aliases: ['chocngheo', 'cakhia2', 'troll'],
  handler: (a, ctx) => {
    let name = ctx.sender;
    if (ctx.mentions && ctx.mentions[0]) name = ctx.mentions[0].name;
    else if (a && a.trim()) {
      const t = resolveTarget(a.trim());
      name = t ? t.displayName : a.trim().replace(/^@/, '');
    }
    return fun.choc(name);
  },
});

register('thinh', {
  aliases: ['thathinh', 'flirt'],
  handler: () => fun.thinh(),
});

register('ghepdoi', {
  aliases: ['ship', 'dohop', 'gd'],
  handler: (a, ctx) => {
    const ms = ctx.mentions || [];
    let names = [];
    if (ms.length >= 2) names = [ms[0].name, ms[1].name];
    else if (ms.length === 1) names = [ctx.sender, ms[0].name];
    else if (a && a.trim()) {
      const parts = a.split(/\||&|,| và /i).map(s => s.trim().replace(/^@/, '')).filter(Boolean);
      names = parts.length >= 2 ? [parts[0], parts[1]] : [ctx.sender, parts[0]];
    } else {
      return 'Ghép ai với ai? Tag 2 người: /ghepdoi @A @B\n(hoặc /ghepdoi Tên A | Tên B)';
    }
    return fun.ghepDoi(names[0], names[1]);
  },
});

register('chon', {
  aliases: ['pick'],
  handler: (a) => {
    const arg = (a || '').trim();
    if (!arg) return 'Cho mình vài lựa chọn nhé: /chon Phở | Bún | Cơm  (hoặc ngăn bằng dấu phẩy)';
    const opts = arg.split(/\||,|;/).map(s => s.trim()).filter(Boolean);
    if (opts.length < 2) return 'Cần ít nhất 2 lựa chọn nhé!';
    return `🎯 Mình chọn: ${opts[Math.floor(Math.random() * opts.length)]}`;
  },
});

register('random', {
  aliases: ['rand'],
  handler: (a) => {
    const nums = (a || '').trim().split(/\s+/).map(Number).filter(n => !isNaN(n));
    let min = 1, max = 100;
    if (nums.length === 1) max = nums[0];
    else if (nums.length >= 2) { min = nums[0]; max = nums[1]; }
    if (min > max) [min, max] = [max, min];
    const r = Math.floor(Math.random() * (max - min + 1)) + min;
    return `🎲 Số ngẫu nhiên (${min}–${max}): ${r}`;
  },
});

register('calc', {
  aliases: ['tinh'],
  handler: (a) => {
    const expr = (a || '').trim();
    if (!expr) return 'Nhập phép tính: /calc 2 + 2 * 3';
    if (!/^[0-9+\-*/(). %]+$/.test(expr)) return 'Chỉ hỗ trợ số và + - * / ( ) % thôi nhé!';
    try {
      const r = Function('"use strict";return (' + expr + ')')();
      if (typeof r !== 'number' || !isFinite(r)) return 'Phép tính không hợp lệ!';
      return `🧮 ${expr} = ${Math.round(r * 1e6) / 1e6}`;
    } catch { return 'Phép tính không hợp lệ!'; }
  },
});

register('vote', {
  aliases: ['poll', 'binhchon'],
  handler: (a, ctx) => {
    const arg = (a || '').trim();
    const poll = polls.get(ctx.threadId);
    if (!arg) {
      return poll ? renderPoll(poll)
        : 'Tạo bình chọn: /vote Câu hỏi? | Lựa chọn 1 | Lựa chọn 2\nBỏ phiếu: /vote <số>  •  Kết thúc: /vote ket';
    }
    if (/^(ket|end|xong|dong|close)$/i.test(arg)) {
      if (!poll) return 'Không có bình chọn nào đang mở!';
      const res = renderPoll(poll, true);
      polls.delete(ctx.threadId);
      return res;
    }
    if (/^\d+$/.test(arg)) {
      if (!poll) return 'Chưa có bình chọn nào! Tạo: /vote Câu hỏi? | A | B';
      const idx = parseInt(arg) - 1;
      if (idx < 0 || idx >= poll.options.length) return `Chọn số từ 1 đến ${poll.options.length}!`;
      poll.votes[ctx.senderId] = idx;
      return `✅ ${ctx.sender} đã bình chọn "${poll.options[idx]}".\n\n` + renderPoll(poll);
    }
    if (arg.includes('|')) {
      const parts = arg.split('|').map(s => s.trim()).filter(Boolean);
      const question = parts.shift();
      if (parts.length < 2) return 'Cần ít nhất 2 lựa chọn! Ví dụ: /vote Ăn gì? | Phở | Bún | Cơm';
      polls.set(ctx.threadId, { question, options: parts.slice(0, 10), votes: {}, by: ctx.sender });
      return `🗳️ BÌNH CHỌN:\n${question}\n\n` + parts.slice(0, 10).map((o, i) => `${i + 1}. ${o}`).join('\n') + `\n\nBỏ phiếu: /vote <số>`;
    }
    return 'Sai cú pháp! Tạo: /vote Câu hỏi? | A | B  •  Bỏ phiếu: /vote <số>';
  },
});

register('marry', {
  aliases: ['kethon', 'cuoi'],
  handler: (a, ctx) => {
    if (!a || !a.trim()) return 'Cầu hôn ai đó: /marry @tên';
    const t = resolveTarget(a.trim());
    if (!t) return `Không tìm thấy "${a.trim()}"! Người đó cần tương tác với bot trước.`;
    return G.economy.marry(ctx.senderId, t.id);
  },
});

register('divorce', {
  aliases: ['lyhon'],
  handler: (a, ctx) => G.economy.divorce(ctx.senderId),
});

// ─── TTS ───────────────────────────────────────────────
register('tts', {
  handler: (a, ctx) => {
    // Return promise - bot.js se handle async + gui file
    return handleTTS(a || '');
  },
});

register('endgame', {
  aliases: ['end', 'ketthuc', 'huy'],
  handler: (a, ctx) => {
    if (G.hasActiveGame(ctx.threadId)) {
      G.endGame(ctx.threadId);
      return 'Đã kết thúc ván chơi!';
    }
    return 'Chưa có ván chơi nào!';
  },
});

// ============================================================
// DISPATCH — Same behavior as original handleCommand()
// ============================================================
function handleCommand(cmd, args, context) {
  const command = cmd.toLowerCase();
  if (process.env.DEBUG_READ) console.log(`[Gỡ lỗi] ID người gửi: "${context.senderId}" - Tên: "${context.sender}"`);

  // Lookup in registry
  const entry = registry.get(command);
  if (!entry) return null;

  // Admin check
  if (entry.admin && !isAdmin(context.senderId)) {
    return 'Bạn không phải admin!';
  }

  return entry.handler(args, context);
}

function checkAutoReply(text) {
  const rules = config.rules;
  const lower = text.toLowerCase().trim();
  if (rules[lower]) return rules[lower];
  for (const [trigger, response] of Object.entries(rules)) {
    if (lower.includes(trigger.toLowerCase())) return response;
  }
  return null;
}

module.exports = { handleCommand, checkAutoReply, isAdmin, games: G, resolveTarget };

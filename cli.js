#!/usr/bin/env node
// CLI test tool - chay offline, test command/game/economy khong can Messenger
// Su dung ID-based system
require('dotenv').config();
const readline = require('readline');
const { handleCommand, checkAutoReply, games } = require('./src/commands');
const { AIChat } = require('./src/ai');

const ai = new AIChat();

// Cau hinh test - dung ID thay vi ten
let currentUserId = process.argv[2] || '100000000000001';  // Test user ID
let currentUserName = process.argv[3] || 'Người dùng thử';       // Display name
let currentThread = 'cli-test';
let isGroup = false;

// Dang ky test user vao registry
games.economy.updateUser(currentUserId, currentUserName);
games.economy.getPlayer(currentUserId, currentUserName);

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
  prompt: '',
});

function updatePrompt() {
  const mode = isGroup ? 'NHÓM' : 'RIÊNG';
  rl.setPrompt(`[${mode}] ${currentUserName}(${currentUserId.slice(-6)})> `);
}

function printReply(text) {
  if (!text) return;
  if (typeof text === 'object' && text.file) {
    console.log(`\x1b[36m[Bot]\x1b[0m [TỆP] ${text.file}`);
    if (text.text) console.log(`\x1b[36m[Bot]\x1b[0m ${text.text}`);
    return;
  }
  console.log(`\x1b[36m[Bot]\x1b[0m ${text}`);
}

async function processInput(line) {
  const trimmed = line.trim();
  if (!trimmed) return;

  // Meta commands (bat dau bang !)
  if (trimmed.startsWith('!')) {
    const parts = trimmed.slice(1).split(/\s+/);
    const meta = parts[0].toLowerCase();

    if (meta === 'help') {
      console.log(`
\x1b[33m=== LỆNH ĐIỀU KHIỂN CHẾ ĐỘ THỬ ===\x1b[0m
  !help             - Hiện hướng dẫn này
  !user <id> [tên]  - Đổi người dùng (ví dụ: !user 12345 Nguyễn Duy)
  !thread <id>      - Đổi ID cuộc trò chuyện (hiện tại: ${currentThread})
  !group            - Đổi chế độ nhóm hoặc tin nhắn riêng (hiện tại: ${isGroup ? 'Nhóm' : 'RIÊNG'})
  !players          - Xem tất cả người chơi
  !users            - Xem danh sách người dùng
  !reset <id>       - Đặt lại dữ liệu người chơi
  !ai               - Xem trạng thái LM Studio
  !exit             - Thoát
`);
      return;
    }

    if (meta === 'user') {
      if (parts.length >= 2) {
        currentUserId = parts[1];
        currentUserName = parts.slice(2).join(' ') || `Người dùng ${currentUserId.slice(-4)}`;
        games.economy.updateUser(currentUserId, currentUserName);
        games.economy.getPlayer(currentUserId, currentUserName);
      }
      console.log(`Người dùng: ${currentUserName} (${currentUserId})`);
      updatePrompt();
      return;
    }

    if (meta === 'thread') {
      currentThread = parts[1] || currentThread;
      console.log(`Cuộc trò chuyện: ${currentThread}`);
      return;
    }

    if (meta === 'group') {
      isGroup = !isGroup;
      console.log(`Chế độ: ${isGroup ? 'Nhóm' : 'RIÊNG'}`);
      updatePrompt();
      return;
    }

    if (meta === 'players') {
      const players = games.economy.players;
      const ids = Object.keys(players);
      if (!ids.length) { console.log('Chưa có người chơi nào.'); return; }
      for (const id of ids) {
        const p = players[id];
        console.log(`  ${p.displayName || p.id} (${id}): ${p.xu} xu trong ví, ngân hàng ${p.bank}, cấp ${p.level}`);
      }
      return;
    }

    if (meta === 'users') {
      const users = games.economy.users;
      const ids = Object.keys(users);
      if (!ids.length) { console.log('Chưa có người dùng nào.'); return; }
      for (const id of ids) {
        console.log(`  ${users[id].name} -> ${id}`);
      }
      return;
    }

    if (meta === 'reset') {
      const id = parts[1];
      if (id && games.economy.players[id]) {
        delete games.economy.players[id];
        games.economy._save();
        console.log(`Đã đặt lại dữ liệu người chơi: ${id}`);
      } else {
        console.log('Không tìm thấy người chơi. Nhập ID của người chơi để đặt lại dữ liệu.');
      }
      return;
    }

    if (meta === 'ai') {
      const health = await ai.checkHealth();
      console.log(`LM Studio: ${health.online ? 'đang hoạt động' : 'ngoại tuyến'}`);
      if (health.models?.length) console.log(`Mô hình: ${health.models.join(', ')}`);
      return;
    }

    if (meta === 'exit' || meta === 'quit') {
      console.log('Tạm biệt!');
      process.exit(0);
    }

    console.log('Lệnh điều khiển không hợp lệ. Gõ !help để xem các lệnh.');
    return;
  }

  // Simulate bot processing
  const ctx = {
    sender: currentUserName,   // Display name
    senderId: currentUserId,   // Facebook ID
    threadId: currentThread,
    isGroup,
  };

  // Parse message giong bot.js - ca DM va Group deu dung /
  let parsed;
  if (trimmed.startsWith('/')) {
    const p = trimmed.slice(1).split(/\s+/);
    parsed = { isCommand: true, command: p[0], args: p.slice(1).join(' '), raw: trimmed };
  } else if (isGroup) {
    const botName = (process.env.BOT_NAME || 'Bot').toLowerCase();
    const lower = trimmed.toLowerCase();
    if (lower.startsWith(`@${botName}`)) {
      const rest = trimmed.slice(botName.length + 1).trim();
      if (rest.startsWith('/')) {
        const p = rest.slice(1).split(/\s+/);
        parsed = { isCommand: true, command: p[0], args: p.slice(1).join(' '), raw: trimmed };
      } else {
        const p = rest.split(/\s+/);
        parsed = { isCommand: true, command: p[0] || 'help', args: p.slice(1).join(' '), raw: trimmed };
      }
    } else {
      parsed = { isCommand: false, raw: trimmed, ignored: true };
    }
  } else {
    parsed = { isCommand: false, raw: trimmed };
  }

  if (parsed.ignored) {
    console.log('\x1b[90m(Bỏ qua tin nhắn nhóm vì chưa gắn thẻ bot)\x1b[0m');
    return;
  }

  // Game input (dung senderId)
  if (games.hasActiveGame(currentThread) && !parsed.isCommand) {
    const result = games.handleGameInput(currentThread, parsed.raw, currentUserId);
    if (result) { printReply(result); return; }
  }

  // Command
  if (parsed.isCommand && parsed.command) {
    const cmd = parsed.command.toLowerCase();

    if (cmd === 'chat') {
      const health = await ai.checkHealth();
      if (health.online) {
        const reply = await ai.chat(currentThread, parsed.args || '', currentUserName);
        printReply(reply);
      } else {
        printReply('AI đang ngoại tuyến.');
      }
      return;
    }

    if (cmd === 'clearchat') {
      printReply(ai.clearHistory(currentThread));
      return;
    }

    if (cmd === 'code') {
      if (!parsed.args) { printReply('/code <mô tả>\nVí dụ: /code hàm tính giai thừa bằng Python'); return; }
      const health = await ai.checkHealth();
      if (!health.online) { printReply('AI đang ngoại tuyến.'); return; }
      const messages = [
        { role: 'system', content: 'Bạn là lập trình viên. Viết mã ngắn gọn, dễ đọc. Chỉ trả về mã và lời giải thích ngắn. Không dùng Markdown.' },
        { role: 'user', content: parsed.args },
      ];
      const reply = await ai.callLMStudio(messages, { temperature: 0.3, maxTokens: 1500 });
      printReply(reply ? reply.substring(0, 2000) : 'AI chưa trả lời được.');
      return;
    }

    // TTS (async)
    if (cmd === 'tts') {
      let result = handleCommand('tts', parsed.args, ctx);
      if (result && typeof result.then === 'function') result = await result;
      printReply(result);
      return;
    }

    const result = handleCommand(parsed.command, parsed.args, ctx);
    if (result) { printReply(result); return; }

    printReply(`Không hiểu "${parsed.command}". Gõ /help để xem các lệnh.`);
    return;
  }

  // DM auto-reply
  if (!isGroup) {
    const auto = checkAutoReply(parsed.raw);
    if (auto) { printReply(auto); return; }
    console.log('\x1b[90m(Chưa có quy tắc tự trả lời phù hợp)\x1b[0m');
  }
}

// === START ===
console.log(`
\x1b[33m╔══════════════════════════════════╗
║   BOT MESSENGER - CHẾ ĐỘ THỬ  ║
║   Nhận diện người dùng bằng ID  ║
╚══════════════════════════════════╝\x1b[0m

Người dùng: ${currentUserName} (${currentUserId})
Cuộc trò chuyện: ${currentThread} | Tin nhắn riêng
Gõ \x1b[33m!help\x1b[0m để xem các lệnh điều khiển.
Gõ \x1b[33m/help\x1b[0m để xem các lệnh của bot.
`);

updatePrompt();
rl.prompt();

rl.on('line', async (line) => {
  await processInput(line);
  rl.prompt();
});

rl.on('close', () => {
  console.log('\nTạm biệt!');
  process.exit(0);
});

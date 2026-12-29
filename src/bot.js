const config = require('../config');
const { handleCommand, checkAutoReply, games } = require('./commands');
const { AIChat } = require('./ai');
const db = require('./db');
const path = require('path');
const fs = require('node:fs/promises');
const domReader = require('./dom-reader');
const messageHandler = require('./message-handler');

const ATTACHMENT_TYPES = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4', '.mp4': 'video/mp4', '.pdf': 'application/pdf',
};
const ATTACHMENT_LABEL_PREFIXES = ['Remove attachment:', 'Gỡ tệp đính kèm:', 'Xóa tệp đính kèm:'];
const ATTACHMENT_REMOVERS = ATTACHMENT_LABEL_PREFIXES.map(prefix => `[aria-label^="${prefix}"]`).join(', ');

function getThreadId(url) {
  const address = new URL(url);
  if (address.origin !== new URL(config.messengerUrl).origin) return null;
  return address.pathname.match(/^\/messages\/(?:e2ee\/)?t\/(\d+)\/?$/)?.[1] || null;
}

// --- 1. CLASS RATE LIMITER (NAM O NGOAI CLASS BOT) ---
class RateLimiter {
  constructor(maxPerMinute = 15) {
    this.max = maxPerMinute;
    this.hits = new Map(); 
  }

  check(senderId) {
    const now = Date.now();
    const times = (this.hits.get(senderId) || []).filter(t => now - t < 60000);
    if (times.length >= this.max) return false;
    times.push(now);
    this.hits.set(senderId, times);
    return true;
  }
}

// --- 2. CLASS BOT ---
class Bot {
  constructor(browser, mainPage) {
    this.browser = browser;
    this.mainPage = mainPage;
    this.ai = new AIChat();
    this.running = false;
    this.tabs = new Map();
    this.pendingTabs = new Map();
    this.checkpoints = db.load('checkpoints', {}); 
    
    // KHOI TAO RATE LIMITER (Chuan)
    this.rateLimiter = new RateLimiter(20); 
    
    // MOC THOI GIAN: Tru 5s de khong sot tin vua gui
    this.startTime = Date.now() - 5000; 
    
    // Set luu ID tin nhan da xu ly
    this.processedMsgIds = new Map();

    // Queue tin nhan cho async replier
    this.messageQueue = [];

    // Safety net chong tu-reply: luu text cac tin bot vua gui.
    // Neu isMe detection that bai (FB doi UI), van khong reply lai chinh minh.
    this.recentSent = [];
  }

  // Ghi nho text vua gui (chong loop tu-reply)
  rememberSent(threadId, text) {
    if (!text) return;
    this.recentSent.push({ threadId, text: text.trim() });
    while (this.recentSent.length > 40) this.recentSent.shift();
  }

  wasRecentlySent(threadId, text) {
    if (!text) return false;
    const t = text.trim();
    if (t.length < 2) return false;
    return this.recentSent.some(sent => sent.threadId === threadId && sent.text === t);
  }

  hasSeen(threadId, msg) {
    return this.processedMsgIds.get(threadId)?.has(this.generateMsgHash(msg));
  }

  markSeen(threadId, msg) {
    let seen = this.processedMsgIds.get(threadId);
    if (!seen) {
      seen = new Set();
      this.processedMsgIds.set(threadId, seen);
    }
    seen.add(this.generateMsgHash(msg));
    if (seen.size > 120) seen.delete(seen.values().next().value);
  }

  // Luu checkpoint: tin nhan cuoi cung da xu ly trong thread
  saveCheckpoint(threadId, msg) {
    this.checkpoints[threadId] = {
      messageId: msg.messageId,
      text: msg.text,
      sender: msg.sender,
      senderId: msg.senderId || null,
      time: Date.now(),
    };
    db.save('checkpoints');
  }

  getCheckpoint(threadId) {
    return this.checkpoints[threadId] || null;
  }

  // Update user registry: map senderId -> displayName
  updateUserRegistry(senderId, displayName) {
    if (!senderId || !displayName || senderId === 'Me' || senderId === 'User') return;
    games.economy.updateUser(senderId, displayName);
  }

  // Mo tab moi cho 1 thread
  async openTab(threadId, threadName, threadUrl = null, skipHistory = false) {

    console.log(`[Bot] Mở tab mới: ${threadName}`);
    let finalUrl = new URL(threadUrl || `t/${threadId}`, config.messengerUrl);
    if (/^\/(?:e2ee\/)?t\//.test(finalUrl.pathname)) {
      finalUrl = new URL(`${finalUrl.pathname.slice(1)}${finalUrl.search}`, config.messengerUrl);
    }
    if (getThreadId(finalUrl.href) !== threadId) throw new Error('URL không khớp cuộc trò chuyện');
    const page = await this.browser.newPage();
    try {
      await page.goto(finalUrl.href, { waitUntil: 'domcontentloaded', timeout: 15000 });
      const composer = await page.waitForSelector(config.selectors.messageInput, { timeout: 15000 });
      await composer.dispose();
      if (getThreadId(page.url()) !== threadId) throw new Error('Tab không mở đúng cuộc trò chuyện');

      const roster = await domReader.readGroupMembers(page);
      const isGroup = roster !== null;
      const members = roster || [];
      for (const member of members) if (member.id) this.updateUserRegistry(member.id, member.name);
      if (isGroup) console.log(`[Bot] ${threadName}: đã xác minh ID của ${members.filter(member => member.id).length}/${members.length} thành viên`);
      const messages = await domReader.readMessages(page, 30, members);
      const checkpoint = this.getCheckpoint(threadId);
      const checkpointIndex = checkpoint?.messageId
        ? messages.findIndex(msg => msg.messageId === checkpoint.messageId) : -1;
      for (const [index, msg] of messages.entries()) {
        if (skipHistory || index <= checkpointIndex || !msg.timestamp || msg.timestamp < Math.max(this.startTime, Date.now() - 60000) - 60000) {
          this.markSeen(threadId, msg);
        }
      }

      const tab = { page, threadId, name: threadName, url: finalUrl.href, isGroup, members, membersUpdatedAt: Date.now() };
      this.tabs.set(threadId, tab);
      console.log(`[Bot] Tab ${threadName}: đã đọc ${messages.length} tin, sẵn sàng nhận tin mới`);
    } catch (err) {
      await page.close().catch(() => {});
      throw err;
    }
  }

  scheduleTab({ id, name, url }, skipHistory = false) {
    if (config.threadIds.length && !config.threadIds.includes(id)) return;
    if (this.tabs.has(id) || this.pendingTabs.has(id)) return;
    const pending = this.openTab(id, name, url, skipHistory)
      .catch(err => console.log(`[Bot] Không mở được tab ${name}: ${err.message}`))
      .finally(() => this.pendingTabs.delete(id));
    this.pendingTabs.set(id, pending);
  }

  // Dong tab
  async closeTab(threadId) {
    const tab = this.tabs.get(threadId);
    if (tab) {
      await tab.page.close().catch(() => {});
      this.tabs.delete(threadId);
    }
  }

  async clickSendButton(page, expectedUrl, expectedDraft = null, attachmentLabels = []) {
    try {
      const result = await page.waitForFunction((selector, url, draft, expectedLabels, attachments) => {
        if (location.href !== url) return false;
        const box = document.querySelector(selector);
        if (!box || (draft !== null && box.innerText.trim() !== draft)) return false;
        const composer = box.closest('[role="region"]') || box.closest('[role="main"]');
        const previews = composer.querySelectorAll(attachments);
        if (expectedLabels.length) {
          if (previews.length !== 1 || !expectedLabels.includes(previews[0].getAttribute('aria-label'))) return false;
        } else if (previews.length) return false;
        const labels = ['Press enter to send', 'Press Enter to send', 'Send', 'Gửi', 'Nhấn Enter để gửi', 'Nhấn enter để gửi'];
        for (const label of labels) {
          const btn = composer?.querySelector(`[role="button"][aria-label="${label}"], button[aria-label="${label}"]`);
          if (btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true' && btn.getClientRects().length) {
            btn.click();
            return true;
          }
        }
        return false;
      }, { polling: 100, timeout: 5000 }, config.selectors.messageInput, expectedUrl, expectedDraft, attachmentLabels, ATTACHMENT_REMOVERS);
      await result.dispose();
      return true;
    } catch {
      return false;
    }
  }

  // Gui tin nhan vao 1 tab — FRONT-LESS hoan toan (khong bringToFront, khong keyboard).
  // Chen text bang su kien 'paste' (Lexical xu ly, giu xuong dong + tieng Viet) roi click Send.
  // => Gui song song nhieu tab cung luc trong 1 cua so.
  async sendMessage(page, text, threadId) {
    try {
      const url = page.url();
      const draft = text.trim();
      if (config.threadIds.length && !config.threadIds.includes(threadId)) return false;
      if (!threadId || getThreadId(url) !== threadId || !draft) return false;
      const ok = await page.evaluate((selector, expectedUrl, t, attachments) => {
        if (location.href !== expectedUrl) return false;
        const box = document.querySelector(selector);
        if (!box || box.innerText.trim() || box.closest('[role="region"]')?.querySelector(attachments)) return false;
        box.focus();
        const dt = new DataTransfer();
        dt.setData('text/plain', t);
        box.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
        return true;
      }, config.selectors.messageInput, url, draft, ATTACHMENT_REMOVERS);
      if (!ok) return false;
      const staged = await page.waitForFunction((selector, expectedUrl, t) =>
        location.href === expectedUrl && document.querySelector(selector)?.innerText.trim() === t,
      { polling: 100, timeout: 2500 }, config.selectors.messageInput, url, draft);
      await staged.dispose();
      if (!await this.clickSendButton(page, url, draft)) return false;
      this.rememberSent(threadId, draft);
      const cleared = await page.waitForFunction((selector, expectedUrl) =>
        location.href === expectedUrl && document.querySelector(selector)?.innerText.trim() === '',
      { polling: 100, timeout: 5000 }, config.selectors.messageInput, url);
      await cleared.dispose();
      return true;
    } catch (err) {
      console.log('[Bot] Lỗi gửi tin:', err.message);
      return false;
    }
  }

  // Gui file (anh, audio, video) qua Messenger
  async sendFile(page, filePath, threadId) {
    try {
      const url = page.url();
      if (config.threadIds.length && !config.threadIds.includes(threadId)) return false;
      if (!threadId || getThreadId(url) !== threadId) return false;
      const info = await fs.stat(filePath);
      if (!info.isFile() || info.size === 0 || info.size > 25 * 1024 * 1024) return false;
      const file = await fs.readFile(filePath);
      const name = path.basename(filePath);
      const type = ATTACHMENT_TYPES[path.extname(name).toLowerCase()] || 'application/octet-stream';
      const labels = ATTACHMENT_LABEL_PREFIXES.map(prefix => `${prefix} ${name}`);
      // Tim input[type="file"] an trong DOM
      // Messenger co 1 hidden file input de upload attachments
      const composer = await page.evaluateHandle((selector, expectedUrl, attachments) => {
        if (location.href !== expectedUrl) return null;
        const box = document.querySelector(selector);
        const region = box?.closest('[role="region"]');
        return region && !box.innerText.trim() && !region.querySelector(attachments) ? region : null;
      }, config.selectors.messageInput, url, ATTACHMENT_REMOVERS);
      const region = composer.asElement();
      if (!region) {
        await composer.dispose();
        return false;
      }
      let fileInput = await region.$('input[type="file"]');

      if (!fileInput) {
        // Thu click nut attach truoc de trigger render file input
        const attachBtn = await region.$('[aria-label^="Attach a file"], [aria-label="Attach file"], [aria-label="Đính kèm tệp"], [aria-label="Thêm tệp"]');
        if (attachBtn) {
          await attachBtn.click();
          await this.sleep(500);
          fileInput = await region.$('input[type="file"]');
          await attachBtn.dispose();
        }
      }

      await region.dispose();
      if (!fileInput) {
        console.log('[Bot] Không tìm thấy ô chọn tệp!');
        return false;
      }

      try {
        // Messenger có thể đọc tệp sau khi nhấn Gửi, lúc tệp tạm đã được dọn.
        const staged = await fileInput.evaluate((input, expectedUrl, filename, mime, encoded) => {
          if (location.href !== expectedUrl || !input.isConnected) return false;
          const bytes = Uint8Array.from(atob(encoded), character => character.charCodeAt(0));
          const transfer = new DataTransfer();
          transfer.items.add(new File([bytes], filename, { type: mime }));
          input.files = transfer.files;
          input.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        }, url, name, type, file.toString('base64'));
        if (!staged) return false;
      } finally {
        await fileInput.dispose();
      }

      let submitted = false;
      try {
        if (!await this.clickSendButton(page, url, '', labels)) return false;
        const cleared = await page.waitForFunction((selector, expectedUrl, attachments, expectedLabels) => {
          if (location.href !== expectedUrl) return false;
          const region = document.querySelector(selector)?.closest('[role="region"]');
          return region && ![...region.querySelectorAll(attachments)].some(button =>
            expectedLabels.includes(button.getAttribute('aria-label')));
        }, { polling: 100, timeout: 4000 }, config.selectors.messageInput, url, ATTACHMENT_REMOVERS, labels);
        await cleared.dispose();
        submitted = true;
        console.log(`[Bot] Đã đưa tệp vào hàng đợi gửi: ${name}`);
        return true;
      } finally {
        if (!submitted) await page.evaluate((selector, expectedUrl, attachments, expectedLabels) => {
          if (location.href !== expectedUrl) return;
          const region = document.querySelector(selector)?.closest('[role="region"]');
          [...region?.querySelectorAll(attachments) || []].find(button =>
            expectedLabels.includes(button.getAttribute('aria-label')))?.click();
        }, config.selectors.messageInput, url, ATTACHMENT_REMOVERS, labels).catch(() => {});
      }
    } catch (err) {
      console.log('[Bot] Lỗi gửi tệp:', err.message);
      return false;
    }
  }

  // === REPLY WRAPPERS (delegate to dom-reader) ===

  async replyToMessage(page, targetText, replyContent, threadId) {
    if (getThreadId(page.url()) !== threadId) return false;
    const clicked = await domReader.replyToMessage(page, targetText);
    if (!clicked) {
      return await this.sendMessage(page, `"${targetText.substring(0, 10)}..."\n${replyContent}`, threadId);
    }
    console.log(`[Bot] Đang trả lời tin nhắn: "${targetText.substring(0, 15)}..."`);
    return await this.sendMessage(page, replyContent, threadId);
  }

  async replyByMessageId(page, targetMid, content, threadId) {
    if (getThreadId(page.url()) !== threadId) return false;
    const clicked = await domReader.replyByMessageId(page, targetMid);
    if (!clicked) return false;
    return await this.sendMessage(page, content, threadId);
  }

  async reactToMessage(page, targetText, emoji, threadId) {
    if (!threadId || getThreadId(page.url()) !== threadId) return false;
    if (config.threadIds.length && !config.threadIds.includes(threadId)) return false;
    return await domReader.reactToMessage(page, targetText, emoji);
  }

  findNewMessages(messages, threadId) {
    const newMsgs = [];
    const now = Date.now();
    const TIME_LIMIT = 30 * 60 * 1000; // 30 phut (tang len de khong sot tin khi LLM cham)

    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];

      // 1. Bo qua tin cua chinh minh
      if (msg.isMe) continue;

      // 1b. Safety net: bo qua neu trung text bot vua gui (isMe co the sai khi FB doi UI)
      if (this.wasRecentlySent(threadId, msg.text)) continue;

      // 2. Loc tin rac/loop
      if (msg.text.startsWith('Rep #')) continue;

      // 3. Check thoi gian — qua cu thi DUNG (break) vi tin cu hon chac chan da xu ly
      if (msg.timestamp && now - msg.timestamp > TIME_LIMIT) continue;
      
      // 4. Check hash — dung CONTINUE thay vi BREAK
      // Truoc day dung break -> gap 1 tin da xu ly la bo het tin phia truoc
      // Gio dung continue -> chi bo tin do, van check tiep cac tin khac
      if (this.hasSeen(threadId, msg)) continue;

      newMsgs.push(msg);
    }

    return newMsgs.reverse();
  }

  // Xu ly 1 tin nhan — delegate to message-handler
  async processMessage(msg, threadId, isGroup, tabPage) {
    return await messageHandler.processMessage(msg, threadId, isGroup, tabPage, this);
  }

  async handleAIChat(threadId, message, sender) {
    if (!message) return 'Bạn muốn nói gì? Ví dụ: /chat xin chào';
    const health = await this.ai.checkHealth();
    if (health.online) return await this.ai.chat(threadId, message, sender);
    return 'AI đang ngoại tuyến.';
  }

  async handleCode(description) {
    if (!description) return '/code <mô tả>\nVí dụ: /code hàm tính giai thừa bằng Python';
    const health = await this.ai.checkHealth();
    if (!health.online) return 'AI đang ngoại tuyến.';

    const messages = [
      {
        role: 'system',
        content: 'Bạn là lập trình viên. Viết mã ngắn gọn, dễ đọc. Trả về mã và lời giải thích ngắn, không dùng Markdown. Dùng chú thích trong mã khi cần. Viết mã theo yêu cầu sau:',
      },
      { role: 'user', content: description },
    ];
    const reply = await this.ai.callLMStudio(messages, { temperature: 0.3, maxTokens: 1500 });
    return reply ? reply.substring(0, 2000) : 'AI chưa trả lời được.';
  }

  // === READER LOOP (doc tin nhan lien tuc, day vao queue) ===
  async readerLoop() {
    console.log('[Đọc tin] Bắt đầu đọc tin nhắn…');
    while (this.running) {
      try {
        // 1. Quet sidebar tim thread chua doc
        const sidebar = this.mainPage.isClosed()
          ? [...this.tabs.values()].find(tab => !tab.page.isClosed())?.page : this.mainPage;
        const unreads = sidebar ? await domReader.scanUnreads(sidebar, config.threadIds) : [];
        for (const thread of unreads) {
          this.scheduleTab(thread);
        }

        // 2. Check lottery/duel auto-expiry cho moi thread co session
        for (const [threadId, session] of games.sessions) {
          if (session.type === 'lottery') {
            const result = games.lottery.checkExpired(session, threadId, games);
            if (result) {
              const tab = this.tabs.get(threadId);
              if (tab && !tab.page.isClosed()) {
                this.messageQueue.push({ threadId, tab, notice: result });
              }
            }
          }
          if (session.type === 'duel' && session.endTime && Date.now() >= session.endTime) {
            // Duel timeout - hoan xu va xoa session
            const challenger = session.challenger;
            games.economy.addXu(challenger.id, challenger.bet);
            games.sessions.delete(threadId);
            const tab = this.tabs.get(threadId);
            if (tab && !tab.page.isClosed()) {
              const notice = `⚔️ Thách đấu hết hạn! Hoàn ${challenger.bet} xu cho ${games.economy.getDisplayName(challenger.id)}.`;
              this.messageQueue.push({ threadId, tab, notice });
            }
          }
        }

        // 3. Doc tin nhan tu tat ca tab dang mo
        await Promise.all(Array.from(this.tabs, async ([threadId, tab]) => {
          if (tab.page.isClosed() || getThreadId(tab.page.url()) !== threadId) {
            this.tabs.delete(threadId);
            if (config.threadIds.includes(threadId)) this.scheduleTab({ id: threadId, name: tab.name, url: tab.url }, true);
            return;
          }
          try {
            const messages = await domReader.readMessages(tab.page, 30, tab.members);
            if (getThreadId(tab.page.url()) !== threadId) return;
            if (!messages.length) { if (process.env.DEBUG_READ) console.log(`[Đọc tin] ${tab.name}: 0 tin nhắn`); return; }

            // DBG: log 2 tin cuoi (chi khi DEBUG_READ=1)
            if (process.env.DEBUG_READ) {
              for (const m of messages.slice(-2)) {
                console.log(`[Đọc tin] "${m.text.substring(0,12)}" ID người gửi=${m.senderId} là tin của bot=${m.isMe} dữ liệu gốc=${JSON.stringify(m._dbg)}`);
              }
            }

            const newMsgs = this.findNewMessages(messages, threadId);
            if (!newMsgs.length) return;

            // Day vao queue
            for (const msg of newMsgs) {
              this.messageQueue.push({ msg, threadId, tab });
              // Danh dau da thay de khong queue lai
              this.markSeen(threadId, msg);
            }

            console.log(`[Đọc tin] ${tab.name}: +${newMsgs.length} tin mới (hàng đợi: ${this.messageQueue.length})`);
          } catch (tabErr) {
            console.log(`[Đọc tin] Lỗi đọc tab ${tab.name}: ${tabErr.message}`);
          }
        }));
      } catch (err) {
        console.log('[Đọc tin] Lỗi:', err.message);
      }

      await this.sleep(config.pollInterval);
    }
  }

  // === REPLIER LOOP — xu ly SONG SONG nhieu thread ===
  // Moi thread chi xu ly 1 tin tai 1 thoi diem (giu thu tu trong thread),
  // nhung nhieu thread khac nhau chay dong thoi (khong bringToFront, gui front-less).
  async replierLoop() {
    console.log('[Trả lời] Sẵn sàng xử lý các cuộc trò chuyện song song…');
    const busy = new Set(); // threadId dang duoc xu ly

    while (this.running) {
      if (this.messageQueue.length === 0) { await this.sleep(300); continue; }

      // Lay tin dau tien thuoc thread chua ban
      const idx = this.messageQueue.findIndex(q => !busy.has(q.threadId));
      if (idx === -1) { await this.sleep(150); continue; }

      const item = this.messageQueue.splice(idx, 1)[0];
      busy.add(item.threadId);

      // KHONG await -> nhieu thread reply cung luc
      this.handleQueueItem(item)
        .catch(err => console.log(`[Trả lời] Lỗi trong cuộc trò chuyện ${item.threadId}: ${err.message}`))
        .finally(() => busy.delete(item.threadId));

      await this.sleep(60); // nhip nho tranh spin CPU
    }
  }

  // Xu ly 1 tin trong queue: sinh reply + gui (front-less)
  async handleQueueItem({ msg, threadId, tab, notice }) {
    if (tab.page.isClosed() || getThreadId(tab.page.url()) !== threadId) return;
    if (notice) {
      if (!await this.sendMessage(tab.page, notice, threadId)) console.log(`[Trả lời] Chưa xác nhận đã gửi thông báo @${tab.name}`);
      return;
    }
    if (msg.timestamp && Date.now() - msg.timestamp > 5 * 60 * 1000) {
      console.log(`[Trả lời] Bỏ qua tin cũ @${tab.name}`);
      return;
    }
    if (tab.isGroup && !msg.senderId && msg.text.startsWith('/') && Date.now() - tab.membersUpdatedAt > 120000) {
      tab.membersUpdatedAt = Date.now();
      const roster = await domReader.readGroupMembers(tab.page);
      if (roster?.some(member => member.id)) {
        tab.members = roster;
        for (const member of roster) if (member.id) this.updateUserRegistry(member.id, member.name);
        const latest = await domReader.readMessages(tab.page, 30, roster);
        msg.senderId = latest.find(item => item.messageId === msg.messageId)?.senderId || null;
      }
    }
    if (getThreadId(tab.page.url()) !== threadId) return;
    msg.displayName = tab.members?.find(member => member.id === msg.senderId)?.name || msg.sender;
    console.log(`[Trả lời] Xử lý tin mới @${tab.name}`);
    const reply = await this.processMessage(msg, threadId, tab.isGroup, tab.page);

    if (reply && typeof reply === 'string' && getThreadId(tab.page.url()) === threadId) {
      let quoted = false;
      // Uu tien dung dong vua doc de van quote dung khi nhieu tin co cung noi dung.
      quoted = await domReader.replyToReadMessage(tab.page, msg).catch(() => false);
      if (!quoted && msg.messageId && !msg.messageId.startsWith('dom_') && !msg.messageId.startsWith('c_')) {
        quoted = await domReader.replyByMessageId(tab.page, msg.messageId).catch(() => false);
      }
      if (!quoted && msg.rowId === undefined) {
        quoted = await domReader.replyToMessage(tab.page, msg.text).catch(() => false);
      }
      const sent = await this.sendMessage(tab.page, reply, threadId);
      console.log(sent ? `[Trả lời] Đã ${quoted ? 'trả lời có trích dẫn' : 'gửi'} @${tab.name}` : `[Trả lời] Chưa xác nhận đã gửi @${tab.name}`);
    }

    this.markAsProcessed(threadId, msg);
  }

  // === MAIN LOOP (song song Reader + Replier) ===
  async startMonitoring() {
    this.running = true;
    console.log('[Bot] Đang khởi động bộ đọc và bộ trả lời tin nhắn…');

    // Ghim thread đang mở vào tab riêng, để đổi chat ở tab chính không đổi đích gửi.
    const mainUrl = this.mainPage.url();
    const mainThreadId = getThreadId(mainUrl);

    // Scan sidebar lan dau, mo tab cho cac thread chua doc
    try {
      const unreads = await domReader.scanUnreads(this.mainPage, config.threadIds);
      console.log(`[Bot] Tìm thấy ${unreads.length} cuộc trò chuyện để theo dõi.`);
      for (const thread of unreads) {
        this.scheduleTab(thread, true);
      }
    } catch (err) {
      console.log('[Bot] Lỗi khi tìm cuộc trò chuyện lúc khởi động:', err.message);
    }
    if (mainThreadId) this.scheduleTab({ id: mainThreadId, name: 'Trang đầu', url: mainUrl }, true);

    // Chay 2 loop song song
    await Promise.all([
      this.readerLoop(),
      this.replierLoop(),
    ]);
  }

  // Check 1 tab: Vet sach tin nhan theo thu tu
  async checkTab(threadId, tab, focus = false) {
    try {
      if (tab.page.isClosed()) {
        this.tabs.delete(threadId);
        return;
      }

      if (focus) {
        await tab.page.bringToFront();
        // Cho du lau de DOM load het tin nhan (mang lag can tang len)
        await this.sleep(1500); 
      }

      // --- VONG LAP VET CAN TIN NHAN ---
      // Chung ta se quet 2 lan de dam bao khong sot tin luc dang reply
      let loopCount = 0;
      const MAX_LOOPS = 3; 

      while (loopCount < MAX_LOOPS) {
        loopCount++;

        // 1. Doc tin nhan tu DOM (Lay 30 tin gan nhat)
        const messages = await domReader.readMessages(tab.page, 30, tab.members);
        if (!messages.length) break;

        // 2. Tim cac tin chua xu ly (Dung logic hash checkpoint rieng)
        const newMsgs = this.findNewMessages(messages, threadId);

        if (newMsgs.length === 0) {
            // Neu khong co tin moi thi thoi, thoat loop de chuyen sang tab khac
            break; 
        }

        console.log(`[Bot] ${tab.name}: phát hiện ${newMsgs.length} tin mới (lượt ${loopCount})`);

        // 3. XU LY TUNG TIN NHAN TRONG HANG CHO (QUEUE)
        for (const msg of newMsgs) {
            console.log(`[Bot] Đang xử lý: "${msg.text.substring(0, 30)}…" từ ${msg.sender}`);
            
            // A. Xu ly Logic (Lay cau tra loi)
            const reply = await this.processMessage(msg, threadId, tab.isGroup, tab.page);
            
            // B. Reply (Neu can)
            if (reply) {
                // Delay nhe de giong nguoi va tranh bi Facebook block spam
                await this.sleep(500); 
                
                if (typeof reply === 'string') {
                    // Thu reply truc tiep
                    const sent = await this.replyToMessage(tab.page, msg.text, reply, threadId);
                    // Neu reply that bai (nut reply an) -> gui tin thuong
                    if (!sent) await this.sendMessage(tab.page, reply, threadId);
                }
            }

            // C. QUAN TRONG: DANH DAU DA XU LY
            // Sau khi da co gang reply (du thanh cong hay khong), ta danh dau tin nay vao Set
            // De vong lap sau khong xu ly lai nua
            this.markAsProcessed(threadId, msg);
            
            // Nghi mot xiu giua cac tin nhan trong cung 1 thread
            await this.sleep(300);
        }
        
        // Sau khi xu ly het 1 batch, cho DOM cap nhat roi quet lai ngay lap tuc
        // De xem trong luc reply co ai nhan them tin moi khong
        await this.sleep(1000);
      }

    } catch (err) {
      console.log(`[Bot] Lỗi kiểm tra tab ${tab.name}:`, err.message);
    }
  }

  async randomDelay() {
    await new Promise(r => setTimeout(r, 200 + Math.random() * 800));
  }

  stop() {
    this.running = false;
    console.log('[Bot] Đang dừng…');
  }

  sleep(ms) {
    return new Promise(r => setTimeout(r, ms));
  }

  generateMsgHash(msg) {
    // Ưu tiên dùng MessageID của Facebook (nếu lấy được từ React Fiber)
    if (msg.messageId) return msg.messageId;
    
    // Nếu không thì dùng ID + Thời gian (đảm bảo duy nhất)
    return `${msg.senderId}_${msg.timestamp}`;
  }

  // Danh dau tin nhan la da xu ly
  markAsProcessed(threadId, msg) {
    this.markSeen(threadId, msg);
    this.saveCheckpoint(threadId, msg);
  }
}

module.exports = { Bot };

// ============================================================
// DOM-READER v2 — Rewritten for Messenger 2026 E2EE DOM
//
// KEY CHANGES from v1:
// - [role="row"] was SIDEBAR → now uses [role="article"] for messages
// - props.message.body/senderName/isOutgoing REMOVED by FB
// - props.message.text is ENCRYPTED (E2EE) → read from DOM innerText
// - Sender parsed from "Message sent ... by SENDER:" pattern
// - Fiber found at level 4 (article) or 13 (div[dir="auto"])
// ============================================================

const config = require('../config');
const MESSAGE_ROWS = 'messenger-bot.message-rows';

function profileId(url) {
  const target = new URL(url);
  if (target.origin !== new URL(config.messengerUrl).origin) return null;
  const id = target.pathname === '/profile.php' ? target.searchParams.get('id') :
    target.pathname.match(/^\/(?:people\/[^/]+\/)?(\d+)\/?$/)?.[1];
  return /^\d+$/.test(id || '') ? id : null;
}

/**
 * Read messages from a Messenger tab.
 * Uses [role="article"] elements + React Fiber for messageId/timestamp.
 * Text and sender are read from DOM (E2EE encrypted in fiber).
 */
async function readMessages(page, count = 20, members = []) {
  try {
    // Wait for message articles to render
    const first = await page.waitForSelector('[role="main"] [role="article"]', { timeout: 3000 }).catch(() => null);
    if (!first) return [];
    await first.dispose();
    const myId = config.myId;
    return await page.evaluate((cnt, _myId, roster, registryName) => {
      const key = Symbol.for(registryName);
      const registry = globalThis[key] ||= { rows: new WeakMap(), next: 0, documentId: performance.timeOrigin };

      // Decode Facebook i64 format: [high, low] or {"0": high, "1": low} or "high_low"
      function decodeI64(raw) {
        if (raw === null || raw === undefined) return null;
        if (typeof raw === 'number') return String(raw);
        if (typeof raw === 'string') {
          // "high_low" split form (from a stringified i64)
          const m = raw.match(/^(-?\d+)_(-?\d+)$/);
          if (m) {
            try {
              let lo = BigInt(m[2]);
              if (lo < 0n) lo += 4294967296n; // treat low as unsigned 32-bit
              return ((BigInt(m[1]) << 32n) + lo).toString();
            } catch (e) {}
          }
          return raw; // already a full id like "100054767970643"
        }
        if (Array.isArray(raw) && raw.length === 2) {
          try { return ((BigInt(raw[0]) << 32n) + BigInt(raw[1] >>> 0)).toString(); } catch (e) { return null; }
        }
        if (typeof raw === 'object' && raw["1"] !== undefined) {
          try { return ((BigInt(raw["0"]) << 32n) + BigInt(raw["1"] >>> 0)).toString(); } catch (e) { return null; }
        }
        return null;
      }

      function parseFbData(data) {
        if (data === null || data === undefined) return null;
        if (typeof data === 'string' || typeof data === 'number') return String(data);
        if (Array.isArray(data)) return data.join('_');
        if (typeof data === 'object') {
          if (data["1"] !== undefined) return data["0"] + "_" + data["1"];
          return JSON.stringify(data);
        }
        return String(data);
      }

      // Split a fiber mention field into an array of primitive strings.
      // FB stores single mention as scalar "id" and multiple as array or "id1,id2".
      function toList(v) {
        if (v === null || v === undefined) return [];
        if (Array.isArray(v)) return v.map(x => (typeof x === 'object' ? decodeI64(x) : String(x)));
        return String(v).split(',').map(s => s.trim()).filter(Boolean);
      }

      // === LANGUAGE-AGNOSTIC ACCESSIBILITY PARSING ===
      // Messenger renders an aria-label that contains the DECRYPTED text even for
      // E2EE threads, in the UI language. We support the common EN + VI variants:
      //   EN: "Message sent 4:31 PM by Hải: <text>"  /  "At 4:31 PM, Hải: <text>"
      //   VI: "Tin nhắn ... <người> ...: <text>"
      // The "You"/"Bạn" sender means it's our own message.
      function parseAria(article) {
        const els = article.querySelectorAll('[aria-label]');
        let mediaOnly = null;
        for (const el of els) {
          const al = el.getAttribute('aria-label') || '';
          // Pattern A: "...Message sent <time> by <sender>: <text>"  (has text)
          let m = al.match(/Message sent (.+?) by ([^:]+?): ([\s\S]+)$/);
          if (m) return { label: al, time: m[1].trim(), sender: m[2].trim(), text: m[3].trim() };
          // Pattern B: "At <time>, <sender>: <text>"
          m = al.match(/^At (.+?), ([^:]+?): ([\s\S]+)$/);
          if (m) return { label: al, time: m[1].trim(), sender: m[2].trim(), text: m[3].trim() };
          // Media message (no text): "...Message sent <time> by <sender>"
          m = al.match(/Message sent [^,]*? by ([^:]+?)\s*$/);
          if (m && !mediaOnly) mediaOnly = { sender: m[1].trim(), text: '' };
        }
        return mediaOnly;
      }

      function parseTime(label) {
        if (!label) return null;
        const clock = label.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)?$/i);
        const today = new Date();
        if (clock) {
          const period = clock[3]?.toUpperCase();
          const hour = Number(clock[1]);
          today.setHours(period ? hour % 12 + (period === 'PM' ? 12 : 0) : hour, Number(clock[2]), 0, 0);
          return today.getTime();
        }
        if (/^[a-z]+ \d{1,2}$/i.test(label)) {
          const date = new Date(`${label}, ${today.getFullYear()}`);
          if (date > today) date.setFullYear(date.getFullYear() - 1);
          return Number.isNaN(date.getTime()) ? null : date.getTime();
        }
        return null;
      }

      const results = [];
      const repeatedLabels = new Map();
      const sourceLabelCounts = new Map();
      const normalizeName = name => name.normalize('NFC').trim().toLowerCase();
      function identifySender(article, senderName) {
        const avatar = article.querySelector('[role="button"][aria-haspopup="dialog"] > img');
        const avatarUrl = avatar?.currentSrc || avatar?.getAttribute('src');
        if (avatarUrl) {
          const imageName = new URL(avatarUrl, location.href).pathname.split('/').pop();
          const byAvatar = roster.filter(member => member.avatar === imageName);
          if (byAvatar.length === 1) return byAvatar[0].id;
        }
        const name = normalizeName(senderName);
        if (!roster.every(member => member.id && member.chatName)) return null;
        const matching = roster.filter(member => normalizeName(member.chatName) === name);
        return matching.length === 1 ? matching[0].id : null;
      }
      const articles = Array.from(
        document.querySelectorAll('[role="main"] [role="article"]')
      );

      articles.forEach(article => {
        const textDivs = article.querySelectorAll('div[dir="auto"]');

        // === 1. SENDER + TEXT (aria-label first, DOM fallback) ===
        const aria = parseAria(article);
        let senderName = aria && aria.sender ? aria.sender : 'User';
        let messageText = aria ? aria.text : '';

        // Fallback text: last non-empty div[dir="auto"]
        if (!messageText) {
          for (let i = textDivs.length - 1; i >= 0; i--) {
            const t = textDivs[i].innerText && textDivs[i].innerText.trim();
            if (t) { messageText = t; break; }
          }
        }
        if (!messageText) return; // Skip media/sticker-only messages

        // Self-detection from sender label (EN "You", VI "Bạn")
        let isMe = false;
        if (/^(You|Bạn)$/i.test(senderName)) { isMe = true; senderName = 'Me'; }

        // === 2. FIBER: messageId, senderId, timestamp, mentions ===
        let messageId = null;
        let senderId = null;
        let timestamp = parseTime(aria?.time);
        let mentions = [];
        let _dbg = {};

        function findMessageInFiber(element, maxLevels) {
          const fiberKey = Object.keys(element).find(k => k.startsWith('__reactFiber'));
          if (!fiberKey) return null;
          let fiber = element[fiberKey];
          for (let i = 0; i < maxLevels; i++) {
            if (!fiber) break;
            const props = fiber.memoizedProps;
            if (props && props.message && (props.message.messageId || props.message.timestampMs)) {
              return { msg: props.message, level: i };
            }
            fiber = fiber.return;
          }
          return null;
        }

        let fiberResult = findMessageInFiber(article, 12);
        if (!fiberResult) {
          for (const td of textDivs) { fiberResult = findMessageInFiber(td, 20); if (fiberResult) break; }
        }
        if (!fiberResult) {
          const children = article.querySelectorAll('div, span');
          for (const child of children) { fiberResult = findMessageInFiber(child, 20); if (fiberResult) break; }
        }

        if (fiberResult) {
          const msg = fiberResult.msg;
          messageId = typeof msg.messageId === 'string' ? msg.messageId : parseFbData(msg.messageId);

          const decoded = Number(decodeI64(msg.timestampMs || msg.timestamp));
          if (decoded && decoded > 1500000000000) timestamp = decoded;

          const rawSenderId = decodeI64(msg.senderId);
          if (rawSenderId) senderId = rawSenderId;
          if (_myId && senderId === _myId) { isMe = true; senderName = 'Me'; }

          // Extract mentions: ids are plaintext even in E2EE; offsets/lengths index into decrypted text.
          const ids = toList(msg.mentionIds);
          const offs = toList(msg.mentionOffsets);
          const lens = toList(msg.mentionLengths);
          for (let k = 0; k < ids.length; k++) {
            let name = '';
            const off = parseInt(offs[k]);
            const len = parseInt(lens[k]);
            if (messageText && !isNaN(off) && !isNaN(len)) {
              name = messageText.substr(off, len).replace(/^@/, '').trim();
            }
            if (ids[k]) mentions.push({ id: String(ids[k]), name });
          }

          _dbg = { senderId, senderName, fiberLevel: fiberResult.level, mentions: mentions.length };
        }

        if (isMe) senderId = _myId || senderId;
        if (!senderId && !isMe) senderId = identifySender(article, senderName);
        if (_myId && senderId === _myId) { isMe = true; senderName = 'Me'; }

        // LƯU Ý: KHÔNG dùng tên để nhận diện "tin của mình" — sẽ nhầm nếu user
        // trùng tên bot. Chỉ dựa vào senderId===myId (cookie c_user, auto theo acc)
        // và nhãn "You/Bạn" trong aria-label → account-agnostic, đổi acc vẫn đúng.

        // === 3. STABLE ID (no random fallback → prevents re-reply loops) ===
        if (!messageId) {
          let h = 0;
          const basis = JSON.stringify([senderName, aria?.time || '', messageText]);
          for (let i = 0; i < basis.length; i++) { h = ((h << 5) - h + basis.charCodeAt(i)) | 0; }
          const occurrence = (repeatedLabels.get(basis) || 0) + 1;
          repeatedLabels.set(basis, occurrence);
          messageId = `c_${h}_${occurrence}`;
        }

        const sourceLabel = aria?.label || null;
        if (sourceLabel) sourceLabelCounts.set(sourceLabel, (sourceLabelCounts.get(sourceLabel) || 0) + 1);
        const signature = JSON.stringify([sourceLabel, messageText]);
        let row = registry.rows.get(article);
        if (row?.signature !== signature) {
          row = { id: ++registry.next, signature };
          registry.rows.set(article, row);
        }

        results.push({
          messageId,
          documentId: registry.documentId,
          rowId: row.id,
          sourceLabel,
          text: messageText,
          timestamp,
          senderId,
          sender: senderName,
          isMe,
          mentions,
          _dbg,
        });
      });

      return results.slice(-cnt).map(message => ({
        ...message,
        sourceLabelUnique: sourceLabelCounts.get(message.sourceLabel) === 1,
      }));
    }, count, myId, members, MESSAGE_ROWS);

  } catch (err) {
    console.log('[Bot] Lỗi đọc tin nhắn:', err.message);
    return [];
  }
}

const REPLY_BUTTON = '[aria-label="Reply to this message"], [aria-label="Trả lời tin nhắn này"], [aria-label="Trả lời"]';
const REACT_BUTTON = '[aria-label="React with an emoji"], [aria-label="React to this message"], [aria-label="Bày tỏ cảm xúc"]';
const CANCEL_REPLY = '[aria-label="Cancel reply"], [aria-label="Hủy trả lời"]';

async function findTextArticle(page, text) {
  return await page.evaluateHandle(t => {
    const articles = [...document.querySelectorAll('[role="main"] [role="article"]')];
    const matches = articles.filter(article => {
      const bubbles = [...article.querySelectorAll('div[dir="auto"]')];
      return bubbles.findLast(bubble => bubble.innerText.trim())?.innerText.trim() === t;
    });
    return matches.length === 1 ? matches[0] : null;
  }, text.trim());
}

async function clickArticleAction(article, url, selector) {
  return await article.evaluate((row, expectedUrl, actionSelector) => {
    if (location.href !== expectedUrl || !row?.isConnected) return false;
    const button = row.querySelector(actionSelector);
    if (!button || button.getAttribute('aria-disabled') === 'true') return false;
    button.click();
    return true;
  }, url, selector);
}

async function selectReply(page, article, url) {
  if (!await clickArticleAction(article, url, REPLY_BUTTON)) {
    const point = await article.evaluate((row, expected) => {
      if (location.href !== expected || !row?.isConnected) return null;
      const text = [...row.querySelectorAll('div[dir="auto"]')];
      const bubble = text.findLast(el => el.innerText.trim() && el.getClientRects().length) || row;
      bubble.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      const rect = bubble.getBoundingClientRect();
      const left = Math.max(rect.left, 0);
      const top = Math.max(rect.top, 0);
      const right = Math.min(rect.right, innerWidth);
      const bottom = Math.min(rect.bottom, innerHeight);
      if (left >= right || top >= bottom) return null;
      return { x: (left + right) / 2, y: (top + bottom) / 2 };
    }, url);
    if (!point || page.url() !== url) return false;
    await page.mouse.move(point.x, point.y);
    const ready = await page.waitForFunction((row, expected, selector) =>
      location.href === expected && row?.isConnected && Boolean(row.querySelector(selector)),
    { polling: 100, timeout: 2500 }, article, url, REPLY_BUTTON).catch(() => null);
    if (!ready) return false;
    await ready.dispose();
    if (!await clickArticleAction(article, url, REPLY_BUTTON)) return false;
  }
  const preview = await page.waitForSelector(CANCEL_REPLY, { timeout: 3000 }).catch(() => null);
  await preview?.dispose();
  return Boolean(preview) && page.url() === url;
}

async function findReadArticle(page, message) {
  return await page.evaluateHandle((documentId, id, label, text, uniqueLabel, registryName) => {
    const rows = [...document.querySelectorAll('[role="main"] [role="article"]')];
    const state = globalThis[Symbol.for(registryName)];
    if (state && state.documentId === documentId && id !== undefined) {
      const match = rows.find(row => {
        if (state.rows.get(row)?.id !== id) return false;
        if (label) return [...row.querySelectorAll('[aria-label]')].some(el => el.getAttribute('aria-label') === label);
        return [...row.querySelectorAll('div[dir="auto"]')].findLast(el => el.innerText.trim())?.innerText.trim() === text;
      });
      if (match) return match;
    }
    if (!label || !uniqueLabel) return null;
    const matches = rows.filter(row => [...row.querySelectorAll('[aria-label]')]
      .some(el => el.getAttribute('aria-label') === label));
    return matches.length === 1 ? matches[0] : null;
  }, message.documentId, message.rowId, message.sourceLabel, message.text, message.sourceLabelUnique, MESSAGE_ROWS);
}

async function replyToReadMessage(page, message) {
  const url = page.url();
  const article = await findReadArticle(page, message);
  try {
    return await selectReply(page, article, url);
  } finally {
    await article.dispose();
  }
}

async function readTaggedProfile(page, message, target) {
  const url = page.url();
  const article = await findReadArticle(page, message);
  const tag = await article.evaluateHandle((row, expected, input) => {
    if (location.href !== expected || !row?.isConnected) return null;
    const clean = value => value.replace(/[\u200b\u2060]/g, '').replace(/^@/, '').trim().normalize('NFC').toLowerCase();
    const tags = [...row.querySelectorAll('div[dir="auto"] [role="button"][aria-haspopup="dialog"]')]
      .filter(item => item.innerText.includes('@') && clean(item.innerText) === clean(input));
    return tags.length === 1 ? tags[0] : null;
  }, url, target);
  if (!tag.asElement()) {
    await article.dispose();
    await tag.dispose();
    return undefined;
  }
  const previous = await page.$$('a[href]');
  let opened = false;
  try {
    opened = await tag.evaluate((element, expected) => {
      if (location.href !== expected || !element?.isConnected || element.getAttribute('aria-expanded') === 'true') return false;
      element.focus();
      element.click();
      return true;
    }, url);
    if (!opened) return null;

    const result = await page.waitForFunction((element, expected, ...previousLinks) => {
      if (location.href !== expected || element?.getAttribute('aria-expanded') !== 'true') return false;
      const links = [...document.querySelectorAll('a[href]')].filter(anchor => {
        if (previousLinks.includes(anchor) || !anchor.getClientRects().length) return false;
        const targetUrl = new URL(anchor.href, location.href);
        return targetUrl.origin === location.origin && (
          /^\/(?:people\/[^/]+\/)?\d+\/?$/.test(targetUrl.pathname) ||
          targetUrl.pathname === '/profile.php' && /^\d+$/.test(targetUrl.searchParams.get('id') || '')
        );
      });
      const urls = [...new Set(links.map(anchor => anchor.href))];
      if (urls.length !== 1) return false;
      links[0].focus();
      return urls[0];
    }, { polling: 100, timeout: 4000 }, tag, url, ...previous);
    const link = await result.jsonValue();
    await result.dispose();
    return profileId(link);
  } catch {
    return null;
  } finally {
    if (opened && page.url() === url) {
      await page.keyboard.press('Escape').catch(() => {});
      await tag.evaluate(element => {
        if (element?.getAttribute('aria-expanded') === 'true') element.click();
      }).catch(() => {});
    }
    await article.dispose();
    await tag.dispose();
    await Promise.all(previous.map(dialog => dialog.dispose()));
  }
}

async function replyByMessageId(page, targetMid) {
  if (!targetMid) return false;
  const url = page.url();
  const article = await page.evaluateHandle(mid => {
    for (const row of document.querySelectorAll('[role="main"] [role="article"]')) {
      for (const element of [row, ...row.querySelectorAll('div, span')]) {
        const key = Object.keys(element).find(name => name.startsWith('__reactFiber'));
        let fiber = key ? element[key] : null;
        for (let level = 0; fiber && level < 20; level++, fiber = fiber.return) {
          const id = fiber.memoizedProps?.message?.messageId;
          const readableId = typeof id === 'object' && id?.[1] !== undefined ? `${id[0]}_${id[1]}` : String(id);
          if (readableId === mid) return row;
        }
      }
    }
    return null;
  }, targetMid);
  try {
    return await selectReply(page, article, url);
  } finally {
    await article.dispose();
  }
}

async function replyToMessage(page, targetText) {
  const url = page.url();
  const article = await findTextArticle(page, targetText);
  try {
    return await selectReply(page, article, url);
  } finally {
    await article.dispose();
  }
}

async function reactToMessage(page, targetText, emoji) {
  const url = page.url();
  const article = await findTextArticle(page, targetText);
  try {
    if (!await clickArticleAction(article, url, REACT_BUTTON)) return false;
    const result = await page.waitForFunction((row, expectedUrl, actionSelector, reaction) => {
      if (location.href !== expectedUrl || row?.querySelector(actionSelector)?.getAttribute('aria-expanded') !== 'true') return false;
      const options = [...document.querySelectorAll('[role="menu"] [role="menuitemradio"]')];
      const matching = options.filter(option => option.getClientRects().length && option.querySelector('img')?.alt === reaction);
      if (matching.length !== 1) return false;
      if (matching[0].getAttribute('aria-checked') !== 'true') matching[0].click();
      return true;
    }, { polling: 100, timeout: 4000 }, article, url, REACT_BUTTON, emoji);
    await result.dispose();
    return true;
  } catch {
    return false;
  } finally {
    await article.dispose();
  }
}

/**
 * Detect if page is a group chat.
 */
async function detectGroup(page) {
  const members = '[aria-label="Chat members"], [aria-label="Thành viên trong đoạn chat"], [aria-label="Group settings"], [aria-label="Cài đặt nhóm"]';
  const info = '[aria-label="Conversation information"], [aria-label="Thông tin về đoạn chat"]';
  const panel = '[aria-label="Chat info"], [aria-label="Thông tin đoạn chat"]';
  let opened = false;
  const url = page.url();
  try {
    if (await page.evaluate(selector => Boolean(document.querySelector(selector)), members)) return true;
    opened = await page.evaluate((selector, expectedUrl) => {
      const button = document.querySelector(selector);
      if (location.href !== expectedUrl || button?.getAttribute('aria-expanded') !== 'false') return false;
      button.click();
      return true;
    }, info, url);
    if (opened) {
      const sidebar = await page.waitForSelector(`${members}, ${panel}`, { timeout: 3000 }).catch(() => null);
      await sidebar?.dispose();
    }
    return page.url() === url && await page.evaluate(selector => Boolean(document.querySelector(selector)), members);
  } catch { return false; }
  finally {
    if (opened && page.url() === url) {
      await page.evaluate((selector, expectedUrl) => {
        const button = document.querySelector(selector);
        if (location.href === expectedUrl && button?.getAttribute('aria-expanded') === 'true') button.click();
      }, info, url).catch(() => {});
    }
  }
}

async function readGroupMembers(page) {
  const url = page.url();
  const info = '[aria-label="Conversation information"], [aria-label="Thông tin về đoạn chat"]';
  const membersButton = '[aria-label="Chat members"], [aria-label="Thành viên trong đoạn chat"]';
  const members = [];
  let openedInfo = false;
  let openedMembers = false;
  try {
    openedInfo = await page.evaluate((selector, expected) => {
      const control = document.querySelector(selector);
      if (location.href !== expected || control?.getAttribute('aria-expanded') !== 'false') return false;
      control.click();
      return true;
    }, info, url);
    const panel = await page.waitForSelector(`${membersButton}, [aria-label="Privacy & support"], [aria-label="Quyền riêng tư và hỗ trợ"]`, { timeout: 3500 }).catch(() => null);
    await panel?.dispose();
    const regionId = await page.evaluate((selector, expected) =>
      location.href === expected ? document.querySelector(selector)?.getAttribute('aria-controls') : null,
    membersButton, url);
    if (!regionId) return null;
    openedMembers = await page.evaluate((selector, expected) => {
      const control = document.querySelector(selector);
      if (location.href !== expected || control?.getAttribute('aria-expanded') !== 'false') return false;
      control.click();
      return true;
    }, membersButton, url);

    const ready = await page.waitForFunction((region, expected) => location.href === expected &&
      Boolean(document.getElementById(region)?.querySelector('[role="listitem"]')),
    { polling: 100, timeout: 5000 }, regionId, url).catch(() => null);
    if (!ready) return members;
    await ready.dispose();

    const entries = await page.evaluate(region => [...document.getElementById(region).querySelectorAll('[role="listitem"]')]
      .map((row, index) => {
        const button = row.querySelector('[role="button"][aria-haspopup="menu"]:not([aria-label])');
        const image = row.querySelector('img, svg image');
        const source = image?.currentSrc || image?.getAttribute('src') || image?.getAttribute('href') || image?.getAttribute('xlink:href');
        return { index, name: button?.innerText.trim(), avatar: source ? new URL(source, location.href).pathname.split('/').pop() : null };
      }).filter(entry => entry.name), regionId);

    for (const entry of entries) {
      const previousMenus = await page.$$('[role="menu"]');
      const opened = await page.evaluate((region, expected, item) => {
        if (location.href !== expected) return false;
        const row = document.getElementById(region)?.querySelectorAll('[role="listitem"]')[item.index];
        const button = row?.querySelector('[role="button"][aria-haspopup="menu"]:not([aria-label])');
        const image = row?.querySelector('img, svg image');
        const source = image?.currentSrc || image?.getAttribute('src') || image?.getAttribute('href') || image?.getAttribute('xlink:href');
        const avatar = source ? new URL(source, location.href).pathname.split('/').pop() : null;
        if (button?.innerText.trim() !== item.name || avatar !== item.avatar) return false;
        button.focus();
        button.click();
        return true;
      }, regionId, url, entry);
      let id = null;
      try {
        if (!opened) continue;
        const profile = await page.waitForFunction((expected, ...previous) => {
          if (location.href !== expected) return false;
          const links = [...document.querySelectorAll('[role="menu"] a[href]')].filter(link =>
            !previous.includes(link.closest('[role="menu"]')) && /^(View profile|Xem trang cá nhân)$/i.test(link.textContent.trim()));
          if (links.length !== 1) return false;
          links[0].focus();
          return links[0].href;
        }, { polling: 100, timeout: 2500 }, url, ...previousMenus).catch(() => null);
        if (profile) {
          id = profileId(await profile.jsonValue());
          await profile.dispose();
        }
      } finally {
        if (opened && page.url() === url) await page.keyboard.press('Escape').catch(() => {});
        await Promise.all(previousMenus.map(menu => menu.dispose()));
      }
      members.push({ name: entry.name, avatar: entry.avatar, id });
    }

    const toggled = await page.evaluate(expected => {
      if (location.href !== expected) return false;
      const customize = document.querySelector('[aria-label="Customize chat"], [aria-label="Tùy chỉnh đoạn chat"]');
      if (customize?.getAttribute('aria-expanded') !== 'false') return false;
      customize.click();
      return true;
    }, url);
    try {
      const editor = await page.evaluate(expected => {
        if (location.href !== expected) return false;
        const button = [...document.querySelectorAll('[role="button"], button')].find(el =>
          /^(Edit nicknames?|Chỉnh sửa biệt danh)$/i.test((el.getAttribute('aria-label') || el.innerText || '').trim()));
        button?.click();
        return Boolean(button);
      }, url);
      if (editor) {
        const dialog = await page.waitForSelector('[role="dialog"] svg image', { timeout: 4000 }).catch(() => null);
        await dialog?.dispose();
        const aliases = await page.evaluate(expected => {
          if (location.href !== expected) return [];
          return [...document.querySelectorAll('[role="dialog"] img, [role="dialog"] svg image')].flatMap(image => {
            const source = image.currentSrc || image.getAttribute('src') || image.getAttribute('href') || image.getAttribute('xlink:href');
            if (!source) return [];
            const avatar = new URL(source, location.href).pathname.split('/').pop();
            for (let row = image.parentElement; row && !row.matches('[role="dialog"]'); row = row.parentElement) {
              if (row.querySelectorAll('img, svg image').length > 1) break;
              const lines = (row.innerText || '').trim().split('\n').map(line => line.trim()).filter(Boolean);
              if (lines.length === 3 && /^(Edit nickname|Chỉnh sửa biệt danh)$/i.test(lines[2])) return [{ avatar, chatName: lines[0], name: lines[1] }];
              if (lines.length === 2 && /^(Set nickname|Đặt biệt danh)$/i.test(lines[1])) return [{ avatar, chatName: lines[0], name: lines[0] }];
            }
            return [];
          });
        }, url);
        for (const member of members) {
          const matches = aliases.filter(alias => alias.avatar === member.avatar && alias.name === member.name);
          if (matches.length === 1) member.chatName = matches[0].chatName;
        }
        await page.evaluate(expected => {
          if (location.href === expected) document.querySelector('[role="dialog"] [aria-label="Close"], [role="dialog"] [aria-label="Đóng"]')?.click();
        }, url);
      }
    } finally {
      if (toggled) await page.evaluate(expected => {
        if (location.href === expected) document.querySelector('[aria-label="Customize chat"][aria-expanded="true"], [aria-label="Tùy chỉnh đoạn chat"][aria-expanded="true"]')?.click();
      }, url).catch(() => {});
    }

    return members;
  } catch (error) {
    console.log('[Bot] Chưa đọc được hết ID thành viên:', error.message);
    return members;
  } finally {
    if (page.url() === url) {
      await page.evaluate((expected, infoSelector, memberSelector, closeInfo, closeMembers) => {
        if (location.href !== expected) return;
        for (const selector of [closeMembers && memberSelector, closeInfo && infoSelector].filter(Boolean)) {
          const control = document.querySelector(selector);
          if (control?.getAttribute('aria-expanded') === 'true') control.click();
        }
      }, url, info, membersButton, openedInfo, openedMembers).catch(() => {});
    }
  }
}

/**
 * Scan sidebar for unread threads.
 * This still works with the sidebar DOM (uses links, not [role="row"]).
 */
async function scanUnreads(mainPage, includeThreadIds = []) {
  try {
    return await mainPage.evaluate((included) => {
      const threads = [];
      const links = document.querySelectorAll(
        '[role="navigation"] a[href*="/t/"]'
      );
      const seen = new Set();

      for (const link of links) {
        const href = link.getAttribute('href') || '';
        const match = href.match(/(?:\/e2ee)?\/t\/(\d+)/);
        if (!match) continue;

        const threadId = match[1];
        if (included.length && !included.includes(threadId)) continue;
        if (seen.has(threadId)) continue;
        seen.add(threadId);

        let hasUnread = false;
        let name = link.querySelector('span[dir="auto"]')?.innerText?.trim() || threadId;

        // Check for "Unread message" / "Tin nhắn chưa đọc" text
        const labels = [link.getAttribute('aria-label'), ...Array.from(link.querySelectorAll('[aria-label]'), el => el.getAttribute('aria-label'))];
        if (labels.some(label => /unread|chưa đọc/i.test(label || '')) ||
            /tin nhắn chưa đọc|unread message/i.test(link.innerText || '')) {
          hasUnread = true;
        }

        // Check font-weight for bold text (unread indicator)
        const spans = Array.from(link.querySelectorAll('span'));
        for (const span of spans) {
          const text = span.innerText.trim();
          if (!text) continue;

          const style = window.getComputedStyle(span);
          const fw = parseInt(style.fontWeight);

          if (fw >= 600 || style.fontWeight === 'bold') {
            hasUnread = true;
            if (fw === 600 && text.length < 40 &&
                !text.includes('Tin nhắn') && !text.includes('Unread')) {
              name = text;
            }
          }

          if ((!name || name === threadId) &&
              fw === 500 && text.length > 0 && text.length < 40) {
            name = text;
          }
        }

        if (hasUnread || included.includes(threadId)) {
          threads.push({ id: threadId, name, url: href });
        }
      }
      return threads;
    }, includeThreadIds);
  } catch (err) {
    console.log('[Bot] Lỗi đọc danh sách cuộc trò chuyện:', err.message);
    return [];
  }
}

module.exports = { readMessages, replyByMessageId, replyToMessage, replyToReadMessage, reactToMessage, readTaggedProfile, detectGroup, readGroupMembers, scanUnreads };

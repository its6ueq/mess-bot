const puppeteer = require('puppeteer-core');
const path = require('path');
const config = require('../config');

async function launchBrowser() {
  console.log('[Trình duyệt] Đang mở cửa sổ Brave riêng cho bot…');
  console.log(`[Trình duyệt] Đường dẫn Brave: ${config.bravePath}`);

  // Dung profile rieng cho bot - khong anh huong Brave chinh cua ban
  const botProfile = path.join(__dirname, '..', 'bot-profile');
  console.log(`[Trình duyệt] Hồ sơ của bot: ${botProfile}`);

  const browser = await puppeteer.launch({
    executablePath: config.bravePath,
    headless: false,
    defaultViewport: null,
    args: [
      '--no-first-run',
      '--no-default-browser-check',
    ],
    userDataDir: botProfile, // Profile rieng, khong dung chung voi Brave chinh
  });

  const pages = await browser.pages();
  const page = pages[0] || await browser.newPage();

  console.log('[Trình duyệt] Đã mở Brave!');
  console.log('[Trình duyệt] Đăng nhập Facebook trong cửa sổ này.');
  console.log('[Trình duyệt] Brave sẽ lưu phiên đăng nhập cho lần sau.');

  return { browser, page };
}

module.exports = { launchBrowser };

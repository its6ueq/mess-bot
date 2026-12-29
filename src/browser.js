const puppeteer = require('puppeteer-core');
const path = require('path');
const config = require('../config');

async function launchBrowser() {
  console.log('[Browser] Khoi dong Brave (cua so rieng cho bot)...');
  console.log(`[Browser] Path: ${config.bravePath}`);

  // Dung profile rieng cho bot - khong anh huong Brave chinh cua ban
  const botProfile = path.join(__dirname, '..', 'bot-profile');
  console.log(`[Browser] Bot profile: ${botProfile}`);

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

  console.log('[Browser] Brave da mo thanh cong!');
  console.log('[Browser] Neu chua dang nhap FB, hay dang nhap trong cua so nay.');
  console.log('[Browser] Session se duoc luu, lan sau khong can dang nhap lai.');

  return { browser, page };
}

module.exports = { launchBrowser };

const config = require('./config');
const { launchBrowser } = require('./src/browser');

async function main() {
  console.log('=================================');
  console.log('  MESSENGER BOT - Multi-Tab      ');
  console.log('=================================');

  // 1. Khoi dong Brave
  const { browser, page } = await launchBrowser();

  // 2. Main tab: vao Messenger de scan sidebar
  console.log('[Main] Vao Messenger...');
  await page.goto(config.messengerUrl, {
    waitUntil: 'networkidle2',
    timeout: 60000,
  });

  if (process.argv.includes('--login-only')) {
    console.log('[Main] Dang nhap Facebook trong Brave, mo Messenger, roi dong cua so de luu phien.');
    await new Promise(resolve => browser.once('disconnected', resolve));
    process.exit(0);
  }

  if (!page.url().startsWith(config.messengerUrl)) {
    console.log('[Main] Dang nhap Facebook trong cua so Brave va mo Messenger.');
    await page.waitForFunction(
      url => window.location.href.startsWith(url),
      { timeout: 120000 },
      config.messengerUrl,
    );
  }

  const cookies = await browser.defaultBrowserContext().cookies();
  const cUser = cookies.find(cookie =>
    cookie.name === 'c_user' && ['.facebook.com', 'www.facebook.com'].includes(cookie.domain)
  );
  if (!cUser) {
    await browser.close();
    throw new Error('Chua nhan dien duoc tai khoan Facebook. Chay npm start -- --login-only de dang nhap.');
  }
  config.myId = cUser.value;
  await page.waitForSelector(config.selectors.conversationList, { timeout: 12000 }).catch(() => {});

  console.log('[Main] Messenger da san sang!');

  // 3. Khoi dong Bot voi browser + main page
  const { Bot } = require('./src/bot');
  const bot = new Bot(browser, page);

  const shutdown = async () => {
    console.log('\n[Bot] Dang tat...');
    bot.stop();
    await browser.close().catch(() => {});
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  browser.once('disconnected', () => {
    if (!bot.running) return;
    bot.stop();
    console.error('[Bot] Mat ket noi Brave.');
    process.exit(1);
  });

  // 5. Bat dau
  await bot.startMonitoring();
}

main().catch(err => {
  console.error('[FATAL]', err);
  process.exit(1);
});

const config = require('./config');
const { launchBrowser } = require('./src/browser');

async function main() {
  console.log('=================================');
  console.log('  BOT MESSENGER NHIỀU TAB      ');
  console.log('=================================');

  // 1. Khoi dong Brave
  const { browser, page } = await launchBrowser();

  // 2. Main tab: vao Messenger de scan sidebar
  console.log('[Khởi động] Đang mở Messenger…');
  await page.goto(config.messengerUrl, {
    waitUntil: 'networkidle2',
    timeout: 60000,
  });

  if (process.argv.includes('--login-only')) {
    console.log('[Khởi động] Đăng nhập Facebook trong Brave, mở Messenger rồi đóng cửa sổ để lưu phiên.');
    await new Promise(resolve => browser.once('disconnected', resolve));
    process.exit(0);
  }

  if (!page.url().startsWith(config.messengerUrl)) {
    console.log('[Khởi động] Đăng nhập Facebook trong cửa sổ Brave và mở Messenger.');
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
    throw new Error('Chưa nhận diện được tài khoản Facebook. Chạy npm start -- --login-only để đăng nhập.');
  }
  config.myId = cUser.value;
  await page.waitForSelector(config.selectors.conversationList, { timeout: 12000 }).catch(() => {});

  console.log('[Khởi động] Messenger đã sẵn sàng!');

  // 3. Khoi dong Bot voi browser + main page
  const { Bot } = require('./src/bot');
  const bot = new Bot(browser, page);

  const shutdown = async () => {
    console.log('\n[Bot] Đang tắt…');
    bot.stop();
    await browser.close().catch(() => {});
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  browser.once('disconnected', () => {
    if (!bot.running) return;
    bot.stop();
    console.error('[Bot] Mất kết nối với Brave.');
    process.exit(1);
  });

  // 5. Bat dau
  await bot.startMonitoring();
}

main().catch(err => {
  console.error('[Lỗi nghiêm trọng]', err);
  process.exit(1);
});

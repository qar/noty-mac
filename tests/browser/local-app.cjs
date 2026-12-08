const { app, Notification, safeStorage } = require('electron');
const path = require('node:path');

if (!process.env.NOTY_TEST_USER_DATA) throw new Error('A temporary user-data directory is required');
app.setPath('userData', process.env.NOTY_TEST_USER_DATA);
app.getAppPath = () => path.resolve(__dirname, '../..');
Notification.isSupported = () => false;
if (process.env.NOTY_TEST_PLAIN_SAFE_STORAGE === '1') safeStorage.decryptString = bytes => bytes.toString();
require('../../dist/main/index');
app.notyTestShowNotification = id => require('../../dist/main/window').showNotification({
  getBounds: () => ({ x: 100, y: 20, width: 24, height: 24 }),
}, id);

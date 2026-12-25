import { launchApp, QA_ROOT } from './harness.mjs';
import fs from 'node:fs';
import path from 'node:path';

const outDir = process.env.QA_WARN_OUT_DIR
  ? path.resolve(process.env.QA_WARN_OUT_DIR)
  : path.join(QA_ROOT, 'evidence', process.env.QA_APP_DIR ? 'static-scan-postfix' : 'static-scan');
fs.mkdirSync(outDir, { recursive: true });

const ctx = await launchApp('builtin-warnings-postfix');
try {
  const messages = await ctx.main(async ({ BrowserWindow, app }) => {
    globalThis.__qaConsoleMsgs = [];
    const pushArgs = (a) => {
      const d = a[1];
      const msg = d && typeof d === 'object' && d.message !== undefined ? d.message : (a[2] !== undefined ? a[2] : String(d));
      globalThis.__qaConsoleMsgs.push(String(msg));
    };
    for (const w of BrowserWindow.getAllWindows()) {
      w.webContents.on('console-message', (...a) => pushArgs(a));
    }
    app.on('browser-window-created', (_, w) => {
      w.webContents.on('console-message', (...a) => pushArgs(a));
    });
    const w = BrowserWindow.getAllWindows()[0];
    if (w) w.webContents.reload();
    await new Promise((r) => setTimeout(r, 2500));
    return globalThis.__qaConsoleMsgs;
  });
  const warns = messages.filter((t) => /Security Warning|unsandboxed|Content-Security-Policy|sandbox/i.test(t));
  const out = {
    appDir: process.env.QA_APP_DIR || null,
    testedAt: new Date().toISOString(),
    totalMessages: messages.length,
    allMessages: messages,
    warns,
  };
  fs.writeFileSync(path.join(outDir, 'electron-builtin-warnings-mainhook.json'), JSON.stringify(out, null, 2));
  console.log('BUILTIN WARNS COUNT:', warns.length);
  if (warns.length) console.log(JSON.stringify(warns, null, 2));
  if (process.env.QA_APP_DIR) process.exitCode = warns.length ? 1 : 0;
} finally {
  await ctx.close();
}

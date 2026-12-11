// Personal, local-only Sign in with ChatGPT smoke test for Windows.
// Uses the official OpenAI DevKit; never prints OAuth credentials.
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { homedir } from 'node:os';

if (process.platform !== 'win32') throw new Error('This test requires Windows.');
const devkit = process.env.SIWC_DEVKIT_DIR || resolve('D:/sign-in-with-chatgpt-devkit');
const { createChatGPT } = await import(pathToFileURL(join(devkit, 'packages/local/dist/index.js')).href);

function powershell(script, input = '') {
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    input, encoding: 'utf8', windowsHide: true, timeout: 30000, maxBuffer: 8 * 1024 * 1024
  });
  if (result.error || result.status !== 0) throw new Error('Windows credential protection or browser launch failed.');
  return result.stdout.trim();
}
const protect = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String([Console]::In.ReadToEnd()); [Console]::Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)))";
const unprotect = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String([Console]::In.ReadToEnd()); [Console]::Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)))";
const credentialEncryption = {
  id: 'windows-dpapi-current-user-v1',
  isAvailable() {
    try { const probe = powershell(protect, 'dGVzdA=='); return powershell(unprotect, probe) === 'dGVzdA=='; } catch { return false; }
  },
  encrypt(plaintext) { return Buffer.from(powershell(protect, Buffer.from(plaintext, 'utf8').toString('base64')), 'base64'); },
  decrypt(ciphertext) { return Buffer.from(powershell(unprotect, Buffer.from(ciphertext).toString('base64')), 'base64').toString('utf8'); }
};
const chatgpt = createChatGPT({
  appName: 'VisionClaude',
  appId: 'visionclaude',
  sendHostId: true,
  redirectPort: 0,
  storageDir: join(process.env.LOCALAPPDATA || homedir(), 'VisionClaude', 'chatgpt'),
  credentialEncryption,
  openBrowser(url) {
    const target = new URL(url);
    if (target.origin !== 'https://auth.openai.com') throw new Error('Unexpected sign-in destination.');
    powershell("$ErrorActionPreference='Stop'; $u=[Console]::In.ReadToEnd(); Start-Process -FilePath $u", target.href);
  }
});
try {
  let session = await chatgpt.getSession();
  if (!session.sharing) {
    console.log('Opening official OpenAI sign-in. Approve ChatGPT plan usage in your browser.');
    session = await chatgpt.signIn();
  }
  if (!session.sharing) throw new Error('ChatGPT plan usage was not granted. No API request made.');
  console.log('ChatGPT plan usage authorized.');
  console.log('Manage usage: https://chatgpt.com/settings/usage');
  const models = await chatgpt.listModels();
  if (!models.length) throw new Error('No eligible models returned.');
  console.log('Available models:', models.map(m => m.slug).join(', '));
  const model = models.find(m => /sol/i.test(m.slug)) || models[0];
  const result = await chatgpt.streamResponse({
    model: model.slug,
    input: [{ role: 'user', content: 'Reply with exactly: VisionClaude ChatGPT connection works.' }],
    signal: AbortSignal.timeout(90000)
  });
  if (!result.text.trim()) throw new Error('Empty AI response.');
  console.log('Model:', model.slug);
  console.log('AI reply:', result.text);
} catch (error) {
  console.error('ChatGPT connection test failed:', error?.code || error?.name || 'unknown', error?.message || '');
  process.exitCode = 1;
}

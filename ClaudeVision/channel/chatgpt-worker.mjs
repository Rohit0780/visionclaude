// Local-only ChatGPT response worker for Windows.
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
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 131072) throw new Error('Request too large');
    chunks.push(chunk);
  }
  const { messages } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!Array.isArray(messages) || !messages.length || messages.length > 13 ||
      messages.some(m => !['user','assistant'].includes(m.role) || typeof m.content !== 'string' || m.content.length > 8000)) throw new Error('Invalid conversation');
  const session = await chatgpt.getSession();
  if (!session.sharing) throw new Error('Run chatgpt-test.mjs on your PC to authorize ChatGPT plan usage.');
  const models = await chatgpt.listModels();
  const model = models.find(m => m.slug === 'gpt-6.2-sol') || models[0];
  if (!model) throw new Error('No eligible model');
  const result = await chatgpt.streamResponse({
    model: model.slug,
    input: messages,
    instructions: 'You are JARVIS, a concise, friendly personal voice assistant. Reply naturally in 1-3 short sentences unless asked for details. You receive transcribed speech, not camera images. Never pretend to see or hear anything beyond the supplied text. Do not claim to execute actions. If asked what the user is looking at, explain that this connection is voice/text only.',
    signal: AbortSignal.timeout(90000)
  });
  if (!result.text.trim()) throw new Error('Empty response');
  process.stdout.write(JSON.stringify({text: result.text.slice(0,8000), model: model.slug}));
} catch (error) {
  process.stdout.write(JSON.stringify({error: error?.code || 'request_failed'}));
  process.exitCode = 1;
}

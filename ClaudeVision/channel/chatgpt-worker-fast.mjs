// Local-only ChatGPT response worker for Windows.
// Uses the official OpenAI DevKit; never prints OAuth credentials.
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline';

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
let availableUntil = 0;
const credentialEncryption = {
  id: 'windows-dpapi-current-user-v1',
  isAvailable() {
    if (Date.now() < availableUntil) return true;
    try { const probe = powershell(protect, 'dGVzdA=='); const ok = powershell(unprotect, probe) === 'dGVzdA=='; if (ok) availableUntil = Date.now() + 60000; return ok; } catch { return false; }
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
let cachedModel;
let modelExpires = 0;
async function chooseModel() {
  if (cachedModel && Date.now() < modelExpires) return cachedModel;
  const models = await chatgpt.listModels();
  const model = models.find(m => m.slug === 'gpt-6.2-sol') || models[0];
  if (!model) throw new Error('No eligible model');
  cachedModel = model;
  modelExpires = Date.now() + 10 * 60 * 1000;
  return model;
}
// Warm the model catalog once; subsequent requests reuse it for ten minutes.
try { await chooseModel(); } catch { /* Report errors on an actual request. */ }
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  const started = performance.now();
  try {
    if (line.length > 131072) throw new Error('Request too large');
    const { messages } = JSON.parse(line);
    if (!Array.isArray(messages) || !messages.length || messages.length > 13 ||
        messages.some(m => !['user','assistant'].includes(m.role) || typeof m.content !== 'string' || m.content.length > 8000)) throw new Error('Invalid conversation');
    const model = await chooseModel();
    const modelMs = Math.round(performance.now() - started);
    let firstDeltaMs = null;
    const result = await chatgpt.streamResponse({
      model: model.slug,
      input: messages,
      instructions: 'You are JARVIS, a friendly personal voice assistant. Answer directly, usually in one or two short sentences; elaborate only when requested. You receive transcribed speech, not camera images. Never pretend to see or hear anything beyond the supplied text. Do not claim to execute actions.',
      signal: AbortSignal.timeout(90000),
      onDelta(delta) { if (delta && firstDeltaMs === null) firstDeltaMs = Math.round(performance.now() - started); }
    });
    if (!result.text.trim()) throw new Error('Empty response');
    process.stdout.write(JSON.stringify({text: result.text.slice(0,8000), model: model.slug, modelMs, firstDeltaMs, totalMs: Math.round(performance.now() - started)}) + '\n');
  } catch (error) {
    cachedModel = undefined;
    process.stdout.write(JSON.stringify({error: error?.code || 'request_failed', totalMs: Math.round(performance.now() - started)}) + '\n');
  }
}

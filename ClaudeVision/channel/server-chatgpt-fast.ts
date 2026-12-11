#!/usr/bin/env bun
/**
 * VisionClaude local ChatGPT plan voice bridge.
 *
 * Bridges an iOS app (camera + voice + Meta Ray-Ban glasses) into a running
 * Claude Code session via the MCP channel contract. Messages from the phone
 * arrive over WebSocket/HTTP and are pushed as channel notifications. Claude
 * replies via the reply tool, which forwards back to the iOS app.
 *
 * Supports:
 *  - Text messages (voice transcriptions)
 *  - Image uploads (camera frames, glasses frames)
 *  - Voice + image combo (describe what I see)
 *  - File attachments
 *  - ElevenLabs TTS for voice responses
 */

import { readFileSync, writeFileSync, mkdirSync, statSync, copyFileSync, existsSync } from 'fs'
import { homedir, networkInterfaces } from 'os'
import { join, extname, basename } from 'path'
import type { ServerWebSocket } from 'bun'

// ── Config ──────────────────────────────────────────────────────────────────
const PORT = Number(process.env.VISIONCLAUDE_PORT ?? 18790)
const STATE_DIR = join(homedir(), '.claude', 'channels', 'visionclaude')
const INBOX_DIR = join(STATE_DIR, 'inbox')    // images from phone
const OUTBOX_DIR = join(STATE_DIR, 'outbox')  // files from Claude
const ENV_FILE = join(STATE_DIR, '.env')

// Load .env for ElevenLabs key
try {
  for (const line of readFileSync(ENV_FILE, 'utf8').split('\n')) {
    const m = line.match(/^(\w+)=(.*)$/)
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2]
  }
} catch {}

let ELEVENLABS_KEY = process.env.ELEVENLABS_API_KEY ?? ''
const ELEVENLABS_VOICE = process.env.ELEVENLABS_VOICE_ID ?? 'XB0fDUnXU5powFXDhCwa' // Charlotte
const ELEVENLABS_MODEL = 'eleven_flash_v2_5'

// ── Auth ──────────────────────────────────────────────────────────────────
// Generate a random token on first run, save it, reuse on restarts
function loadOrCreateToken(): string {
  const tokenFile = join(STATE_DIR, '.channel-token')
  try {
    const existing = readFileSync(tokenFile, 'utf8').trim()
    if (existing.length >= 16) return existing
  } catch {}
  // Generate a 32-char hex token
  const token = Array.from(crypto.getRandomValues(new Uint8Array(16)))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('')
  mkdirSync(STATE_DIR, { recursive: true })
  writeFileSync(tokenFile, token, { mode: 0o600 })
  return token
}
const CHANNEL_TOKEN = process.env.VISIONCLAUDE_TOKEN ?? loadOrCreateToken()

function checkAuth(req: Request): boolean {
  // Check Authorization header: "Bearer <token>"
  const authHeader = req.headers.get('authorization')
  if (authHeader === `Bearer ${CHANNEL_TOKEN}`) return true
  // Check query param: ?token=<token>
  const url = new URL(req.url)
  if (url.searchParams.get('token') === CHANNEL_TOKEN) return true
  return false
}

function unauthorized(): Response {
  return Response.json(
    { error: 'unauthorized', hint: 'Set the channel token in iOS app Settings → Channel Token' },
    { status: 401 }
  )
}

// ── Types ───────────────────────────────────────────────────────────────────
type WireOut =
  | { type: 'reply'; id: string; text: string; audio_url?: string }
  | { type: 'status'; status: string }
  | { type: 'thinking'; text: string }

const clients = new Set<ServerWebSocket<unknown>>()
let seq = 0

// Activity log (last 50 messages)
type ActivityEntry = { ts: string; direction: 'in' | 'out'; source: string; text: string; hasImage?: boolean }
const activityLog: ActivityEntry[] = []
function logActivity(entry: ActivityEntry) {
  activityLog.unshift(entry)
  if (activityLog.length > 50) activityLog.length = 50
}

function nextId() { return `vc${Date.now()}-${++seq}` }

function broadcast(m: WireOut) {
  const data = JSON.stringify(m)
  for (const ws of clients) if (ws.readyState === 1) ws.send(data)
}

function log(msg: string) {
  process.stderr.write(`[visionclaude] ${msg}\n`)
}

// ── ElevenLabs TTS ──────────────────────────────────────────────────────────
async function generateTTS(text: string): Promise<string | undefined> {
  if (!ELEVENLABS_KEY) return undefined
  try {
    const resp = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${ELEVENLABS_VOICE}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'xi-api-key': ELEVENLABS_KEY,
        },
        body: JSON.stringify({
          text: text.slice(0, 2000),
          model_id: ELEVENLABS_MODEL,
          voice_settings: { stability: 0.5, similarity_boost: 0.75 },
        }),
      }
    )
    if (!resp.ok) {
      log(`TTS error: ${resp.status}`)
      return undefined
    }
    mkdirSync(OUTBOX_DIR, { recursive: true })
    const buf = Buffer.from(await resp.arrayBuffer())
    const name = `tts-${Date.now()}.mp3`
    writeFileSync(join(OUTBOX_DIR, name), buf)
    return `/files/${name}`
  } catch (e) {
    log(`TTS error: ${e}`)
    return undefined
  }
}

// ChatGPT plan-powered local voice assistant. Images are not sent to OpenAI.
type Turn = { role: 'user' | 'assistant'; content: string }
let history: Turn[] = []
let queue: Promise<void> = Promise.resolve()
let pending = 0
const seen = new Set<string>()
function startWorker() {
  const proc = Bun.spawn(['node',join(import.meta.dir,'chatgpt-worker-fast.mjs')], {stdin:'pipe',stdout:'pipe',stderr:'pipe',windowsHide:true})
  const reader = proc.stdout.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  // Drain diagnostics without exposing account-related contents.
  void (async () => {
    try { for await (const _chunk of proc.stderr) {} } catch {}
  })()
  return {
    proc,
    async request(messages: Turn[]) {
      proc.stdin.write(JSON.stringify({messages})+'\n')
      proc.stdin.flush()
      while (true) {
        const newline = buffer.indexOf('\n')
        if (newline >= 0) {
          const line = buffer.slice(0,newline)
          buffer = buffer.slice(newline+1)
          return JSON.parse(line)
        }
        const {done,value} = await reader.read()
        if (done) throw new Error('Worker exited')
        buffer += decoder.decode(value,{stream:true})
        if (buffer.length > 131072) throw new Error('Worker response too large')
      }
    }
  }
}
let worker: ReturnType<typeof startWorker> | undefined
function getWorker() {
  if (!worker || worker.proc.exitCode !== null) worker = startWorker()
  return worker
}
try { getWorker() } catch { log('Worker prewarm failed; will retry on demand.') }
function deliver(id: string, text: string, source: 'iphone' | 'rayban', image?: {path:string;name:string}): void {
  const question = typeof text === 'string' ? text.trim().slice(0,8000) : ''
  if (!question) return
  if (seen.has(id)) return
  seen.add(id)
  if (seen.size > 100) seen.delete(seen.values().next().value!)
  if (pending >= 3) {
    broadcast({type:'reply',id:nextId(),text:'I am busy. Please try again shortly.'})
    return
  }
  pending++
  queue = queue.then(async () => {
    try {
      if (!clients.size) return
      broadcast({ type:'thinking', text:'Thinking...' })
      const messages = [...history.slice(-10), {role:'user',content:question}]
      const started = performance.now()
      const current = getWorker()
      const timer = setTimeout(() => current.proc.kill(), 120000)
      try {
        const result = await current.request(messages as Turn[])
        if (typeof result.text !== 'string') {
          log('ChatGPT request failed: '+String(result.error || 'request_failed'))
          broadcast({type:'reply',id:nextId(),text:'ChatGPT could not respond. Check the PC console and your account usage.'})
          return
        }
        history = [...messages,{role:'assistant',content:result.text}].slice(-12) as Turn[]
        broadcast({type:'reply',id:nextId(),text:result.text})
        logActivity({ts:new Date().toISOString(),direction:'out',source:'chatgpt',text:result.text.slice(0,100)})
        log('ChatGPT reply delivered ('+String(result.model)+') | model lookup '+result.modelMs+'ms | first text '+result.firstDeltaMs+'ms | AI complete '+result.totalMs+'ms | total backend '+Math.round(performance.now()-started)+'ms')
      } catch (error) {
        current.proc.kill()
        if (worker === current) worker = undefined
        throw error
      } finally { clearTimeout(timer) }
    } catch {
      broadcast({type:'reply',id:nextId(),text:'The ChatGPT connection failed. Check your PC.'})
      log('ChatGPT worker failed; verify Node and the DevKit installation.')
    } finally { pending-- }
  })
}

// ── HTTP + WebSocket Server ─────────────────────────────────────────────────
function mime(ext: string) {
  const m: Record<string, string> = {
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
    '.gif': 'image/gif', '.webp': 'image/webp', '.mp3': 'audio/mpeg',
    '.mp4': 'video/mp4', '.pdf': 'application/pdf', '.txt': 'text/plain',
  }
  return m[ext] ?? 'application/octet-stream'
}

Bun.serve({
  port: PORT,
  hostname: '0.0.0.0',  // allow LAN connections from phone
  async fetch(req, server) {
    const url = new URL(req.url)

    // ── WebSocket upgrade ───────────────────────────────────────────────
    if (url.pathname === '/ws') {
      if (!checkAuth(req)) return unauthorized()
      if (server.upgrade(req)) return
      return new Response('upgrade failed', { status: 400 })
    }

    // ── Health check (no auth — just a ping) ─────────────────────────
    if (url.pathname === '/health') {
      return Response.json({
        status: 'ok',
        mode: 'channel',
        clients: clients.size,
        tts: false,
        auth: 'required',
      })
    }

    // ── Local IP endpoint ─────────────────────────────────────────────
    if (url.pathname === '/local-ip') {
      const nets = networkInterfaces()
      const ips: string[] = []
      for (const name of Object.keys(nets)) {
        for (const net of nets[name] ?? []) {
          if (net.family === 'IPv4' && !net.internal) ips.push(net.address)
        }
      }
      return Response.json({ ips, preferred: ips[0] ?? 'unknown' })
    }

    // ── Token endpoint (localhost only — so user can grab it) ────────
    if (url.pathname === '/token') {
      const peer = server.requestIP(req)?.address
      const isLocal = peer === '127.0.0.1' || peer === '::1' || peer === '::ffff:127.0.0.1'
      if (!isLocal) {
        return Response.json({ error: 'token only available from localhost' }, { status: 403 })
      }
      return Response.json({ token: CHANNEL_TOKEN })
    }

    // ── Serve files (TTS audio, attachments) ────────────────────────────
    if (url.pathname.startsWith('/files/')) {
      if (!checkAuth(req)) return unauthorized()
      const f = url.pathname.slice(7)
      if (f.includes('..') || f.includes('/')) return new Response('bad', { status: 400 })
      try {
        return new Response(readFileSync(join(OUTBOX_DIR, f)), {
          headers: {
            'content-type': mime(extname(f).toLowerCase()),
            'access-control-allow-origin': '*',
          },
        })
      } catch {
        return new Response('404', { status: 404 })
      }
    }

    // ── Auth-protected endpoints ────────────────────────────────────────
    if (['/upload', '/message', '/files/'].some(p => url.pathname.startsWith(p)) && !checkAuth(req)) {
      return unauthorized()
    }

    // ── Image upload from iOS app ───────────────────────────────────────
    if (url.pathname === '/upload' && req.method === 'POST') {
      return (async () => {
        const form = await req.formData()
        const id = String(form.get('id') ?? nextId())
        const text = String(form.get('text') ?? '')
        const source = (String(form.get('source') ?? 'iphone')) as 'iphone' | 'rayban'
        const f = form.get('image') ?? form.get('file')

        let image: { path: string; name: string } | undefined
        // Do not persist or forward camera images in text-only mode.

        deliver(id, text, source, image)
        return new Response(null, { status: 204 })
      })()
    }

    // ── Text-only message via POST ──────────────────────────────────────
    if (url.pathname === '/message' && req.method === 'POST') {
      return (async () => {
        const body = await req.json() as { text?: string; source?: string; id?: string }
        const id = body.id ?? nextId()
        const source = (body.source ?? 'iphone') as 'iphone' | 'rayban'
        const text = body.text ?? ''
        deliver(id, text, source)
        logActivity({ ts: new Date().toISOString(), direction: 'in', source, text: text.slice(0, 100) })
        return Response.json({ ok: true, id, delivered_to: clients.size, clients: clients.size })
      })()
    }

    // ── Activity log ─────────────────────────────────────────────────────
    if (url.pathname === '/activity') {
      if (!checkAuth(req)) return unauthorized()
      return Response.json({ activity: activityLog })
    }

    // ── CORS preflight ──────────────────────────────────────────────────
    if (req.method === 'OPTIONS') {
      return new Response(null, {
        headers: {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET, POST, OPTIONS',
          'access-control-allow-headers': 'content-type',
        },
      })
    }

    // ── Root: show status page ──────────────────────────────────────────
    if (url.pathname === '/') {
      try {
        const html = readFileSync(join(import.meta.dir, 'status.html'), 'utf8')
        return new Response(html, {
          headers: { 'content-type': 'text/html; charset=utf-8' },
        })
      } catch {
        return new Response('Status page not found', { status: 500 })
      }
    }

    return new Response('404', { status: 404 })
  },

  websocket: {
    open: ws => {
      clients.add(ws)
      log(`📱 client connected (${clients.size} total)`)
      ws.send(JSON.stringify({ type: 'status', status: 'connected' }))
    },
    close: ws => {
      clients.delete(ws)
      log(`📱 client disconnected (${clients.size} total)`)
    },
    message: (_, raw) => {
      try {
        const msg = JSON.parse(String(raw)) as {
          id?: string
          text?: string
          source?: string
          image?: string  // base64
        }
        const id = msg.id ?? nextId()
        const source = (msg.source ?? 'iphone') as 'iphone' | 'rayban'

        // If image is included as base64, save to disk
        let image: { path: string; name: string } | undefined
        // Camera frames intentionally ignored in text-only mode.

        if (msg.text?.trim() || image) {
          deliver(id, msg.text?.trim() ?? '', source, image)
        }
      } catch (e) {
        log(`WS parse error: ${e}`)
      }
    },
  },
})

log(`🚀 VisionClaude channel running on http://0.0.0.0:${PORT}`)
log(`   WebSocket: ws://localhost:${PORT}/ws`)
log(`   Health:    http://localhost:${PORT}/health`)
log(`   Upload:    POST http://localhost:${PORT}/upload`)
log('   TTS: iPhone Apple speech (no cloud TTS)')
log(``)
log('   Channel token available on localhost dashboard')
log(`   Dashboard:  http://localhost:${PORT}`)
log(`   Enter token in iOS app → Settings → Channel Token`)

// Auto-open dashboard in default browser
log('ChatGPT fast mode: warm worker, cached model, voice/text only. Open dashboard manually.')

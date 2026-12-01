/**
 * dsh-genshin-lisa-notice — host entry.
 *
 * Two alert kinds, two counters:
 * - completion: an agent turn is about to close (`agent/turn-stopping`) —
 *   the execution finished.
 * - interaction: the agent is about to ask the user for input
 *   (`tools/pre-execute` for the `ask_user_question` tool). Note this must
 *   fire BEFORE dispatch: ask_user_question's execute() blocks until the
 *   user answers, so `tools/result` would fire far too late.
 *
 * dsh-scope routes scoped events up the scope chain, so an app-level
 * listener hears every agent composed under it.
 *
 * Audio configuration: this plugin's own Config schema (exported below) holds
 * every user-editable field, marked `volatile()` so a settings write commits
 * into the running references instead of remounting the entry, and so the
 * browser half can render the same section through `ctx.configForms`.
 * Each audio value is one of:
 *   - ''                     — the field's packaged default voice
 *   - a built-in voice key   — any asset under assets/*.mp3 (strip .mp3)
 *   - a custom absolute path — an uploaded file under $DSH_HOME/data/...
 * The host serves the selected voice through the fixed audio routes; the
 * built-in voice list (with friendly labels) is exposed by GET /voices.
 *
 * HTTP routes (mounted when a webServer exists):
 * - GET  /dsh-genshin-lisa-notice/voices            — built-in voice list
 * - GET  /dsh-genshin-lisa-notice/voice.mp3?key=…   — one packaged voice (preview)
 * - GET  /dsh-genshin-lisa-notice/alert.mp3         — completion sound
 * - GET  /dsh-genshin-lisa-notice/interaction.mp3   — interaction sound
 * - POST /dsh-genshin-lisa-notice/upload?kind=…     — store a custom mp3
 * - GET  /dsh-genshin-lisa-notice/poll              — drains both counters
 */
import { existsSync, mkdirSync, readdirSync, appendFileSync, statSync, renameSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, dirname, resolve, relative, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import z from '@deepseek-ai/schemastery'
import { buildFeishuCard, describeFailure, formatSessionLabel } from './feishu-card.js'
import { createFeishuBot, messageText, pickRoute, stripTargetToken, parseRouteState } from './feishu-bot.js'

export const name = 'dsh-genshin-lisa-notice'

const MAX_UPLOAD_BYTES = 20 * 1024 * 1024

// Friendly display names for the known built-in voices; unknown keys fall
// back to the base name with dashes replaced by "·".
const VOICE_LABELS = {
  'lisa-notice': '丽莎姐姐聊聊天',
  'luoshaliya-jiaban': '罗莎莉亚不加班',
  systemsound1: '系统音效 1',
  systemsound2: '系统音效 2',
  systemsound3: '系统音效 3',
}
const DEFAULT_VOICES = { completion: 'lisa-notice', interaction: 'luoshaliya-jiaban' }
const labelOf = (key) => VOICE_LABELS[key] || key.replace(/-/g, '·')

const assetsDir = fileURLToPath(new URL('../assets/', import.meta.url))
const builtinKeys = readdirSync(assetsDir).filter((f) => f.endsWith('.mp3')).map((f) => f.slice(0, -4))
const assetPath = (key) => join(assetsDir, key + '.mp3')

/**
 * User-editable preferences. Fields marked `volatile()` accept live writes
 * from the settings document: the Loader commits new values into the running
 * references, so the audio routes and the Feishu sender below always read the
 * latest value without a remount.
 */
export const Config = z.object({
  completionAudio: z
    .string()
    .description('完成提醒语音：内置语音 key 或自定义音频路径；留空使用默认语音')
    .default('')
    .volatile(),
  interactionAudio: z
    .string()
    .description('交互提醒语音：内置语音 key 或自定义音频路径；留空使用默认语音')
    .default('')
    .volatile(),
  soundEnabled: z
    .boolean()
    .description('是否播放声音提醒')
    .default(true)
    .volatile(),
  notificationEnabled: z
    .boolean()
    .description('是否发送浏览器系统通知')
    .default(true)
    .volatile(),
  feishuEnabled: z
    .boolean()
    .description('是否发送飞书 webhook 通知')
    .default(false)
    .volatile(),
  feishuWebhook: z
    .string()
    .description('飞书自定义机器人 Webhook 地址')
    .default('')
    .volatile(),
  feishuBotEnabled: z
    .boolean()
    .description('使用飞书助手（应用机器人）：通知发到指定群聊，并能把群里对通知的回复送回原会话')
    .default(false)
    .volatile(),
  feishuAppId: z
    .string()
    .description('飞书应用的 App ID（cli_ 开头）')
    .default('')
    .volatile(),
  feishuAppSecret: z
    .string()
    .description('飞书应用的 App Secret（旧字段；新安装请用凭据库）')
    .default('')
    .role('secret')
    .volatile(),
  feishuAppSecretRef: z
    .string()
    .description('凭据库中保存 App Secret 的名字（env 风格）；留空则只用旧字段')
    .default('DSH_FEISHU_APP_SECRET')
    .volatile(),
  feishuChatId: z
    .string()
    .description('助手所在群聊的 chat_id（oc_ 开头）')
    .default('')
    .volatile(),
  feishuPollSeconds: z
    .number()
    .description('拉取群里回复的间隔（秒），2–60')
    .default(5)
    .volatile(),
  feishuAllowedSenders: z
    .string()
    .description('允许驱动会话的飞书 open_id（逗号分隔）；留空表示谁都不允许')
    .default('')
    .volatile(),
  feishuIncludeResult: z
    .boolean()
    .description('飞书卡片是否包含结果正文（关闭则只发状态与任务摘要）')
    .default(true)
    .volatile(),
})

export function apply(ctx, config) {
  let pendingCompletion = 0
  let pendingInteraction = 0
  let pendingFailure = 0
  // One entry per completed turn, so concurrent sessions each keep their own
  // summary instead of overwriting a single global slot.
  let pendingSummaries = []
  let pendingInteractionSummary = ''
  const pendingFailureSummaries = []
  // Everything summary-related is keyed by session id: several sessions may run
  // at once and completion order is nondeterministic, so a single global "last
  // message" would attribute one session's text to another session's alert.
  const sessionTexts = new Map() // sessionId -> { task, result }
  const sessionModels = new Map() // sessionId -> { provider, model }

  // The Harness injects boilerplate into a turn: a runtime-context block in
  // English, and `<system-reminder>` blocks (the skill catalogue, tool notices).
  // None of it is what the human asked, so notifications must never quote it:
  // the blocks are removed, leftover boilerplate lines are dropped, and a message
  // that consisted only of them is ignored entirely.
  const RUNTIME_LINE = /^\s*(?:Current (?:runtime context|working directory|DSH|DeepSeek Harness)|Approval prompts are disabled|Time sampled|Browser time zone|Elapsed since)/i
  const cleanUserText = (text) => String(text ?? '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '\n')
    // An unclosed block runs to the end of the message.
    .replace(/<system-reminder>[\s\S]*$/i, '\n')
    .split(/\r?\n/)
    .filter((line) => RUNTIME_LINE.test(line) === false)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  // A `request/header` payload is `{ header: EpochHeader, reason }` where the
  // call configuration sits in `header.config`; `request/context` carries
  // `{ provider, model }` at the top level. Accept either shape.
  const modelOfPayload = (data) => {
    if (data === null || typeof data !== 'object') return null
    const header = data.header !== null && typeof data.header === 'object' ? data.header : data
    const config = header.config !== null && typeof header.config === 'object' ? header.config : header
    const model = config && typeof config.model === 'string' ? config.model : ''
    if (model === '') return null
    return { provider: typeof config.provider === 'string' ? config.provider : '', model }
  }
  const armed = new Set() // sessionIds whose turn just stopped
  // Model-request failures, kept per session so a later `agent/error` can report
  // the concrete cause (status code, provider code, message). `reportedTurn`
  // suppresses duplicate alerts for the same failed turn.
  const failures = new Map() // sessionId -> { status?, code, message, at }
  const reportedTurn = new Map() // sessionId -> turn number

  const textOf = (content) => {
    if (typeof content === 'string') return content.trim()
    if (Array.isArray(content)) {
      return content
        .filter((b) => b && (b.type === 'text' || b.type === 'markdown'))
        .map((b) => (typeof b.text === 'string' ? b.text : ''))
        .join('\n')
        .trim()
    }
    return ''
  }
  const clip = (s, n) => {
    const t = String(s || '').trim().replace(/\s+/g, ' ')
    return t.length > n ? t.slice(0, n) + '…' : t
  }
  const textsOf = (sessionId) => (sessionId !== '' ? sessionTexts.get(sessionId) : undefined) || { task: '', result: '' }
  // An Agent's session identity is `agent.id` — the Agent interface's `id` is
  // the SessionId it shares with `agent.session` (there is no `sessionId`).
  // `agent.session.id` is a defensive fallback.
  const agentSessionId = (agent) => {
    if (!agent) return ''
    if (typeof agent.id === 'string' && agent.id !== '') return agent.id
    const session = agent.session
    if (session && typeof session.id === 'string' && session.id !== '') return session.id
    return ''
  }
  // Question text from an ask_user_question execution's parsed arguments.
  //
  // `ask_user_question` can carry SEVERAL questions in one call; a card that only
  // showed the first one left the others invisible in Feishu, so the whole batch
  // is rendered, numbered, with its options.
  const extractQuestion = (exec) => {
    try {
      const args = exec && exec.arguments
      const qs = args && Array.isArray(args.questions) ? args.questions : []
      if (qs.length === 0) return ''
      const lines = []
      qs.forEach((item, index) => {
        const text = item && typeof item.question === 'string' ? item.question.trim() : ''
        if (text === '') return
        if (qs.length === 1) {
          lines.push(text)
        } else {
          const header = item && typeof item.header === 'string' && item.header.trim() !== '' ? `【${item.header.trim()}】` : ''
          lines.push(`${index + 1}. ${header}${text}`)
        }
        const labels = Array.isArray(item && item.options)
          ? item.options.map((option) => (option && typeof option.label === 'string' ? option.label.trim() : '')).filter((label) => label !== '')
          : []
        if (labels.length > 0) lines.push(`   - 选项：${labels.join(' / ')}${item.multiSelect === true ? '（可多选）' : ''}`)
        else if (item && item.multiSelect === true) lines.push('   - 可多选')
      })
      if (lines.length === 0) return ''
      if (qs.length > 1) lines.push(`答复：引用回复本卡片，按顺序每行回答一个问题（共 ${qs.length} 个）`)
      return lines.join('\n').trim()
    } catch (error) {
      return ''
    }
  }

  // Volatile config fields arrive as live references; read them at use time so
  // a settings write is visible without remounting this entry.
  const readRef = (ref, fallback) => {
    try {
      const value = ref !== null && typeof ref === 'object' && typeof ref.get === 'function' ? ref.get() : ref
      return value === undefined || value === null ? fallback : value
    } catch (error) {
      return fallback
    }
  }
  const readString = (ref, fallback) => {
    const value = readRef(ref, fallback)
    return typeof value === 'string' ? value : fallback
  }

  // ── App Secret storage ──────────────────────────────────────────────────
  // The secret belongs in the credential store, not in this bundle's Config: a
  // config value flows through the settings API, the client mirror and any config
  // export, while a credential is host-only. `credentials.resolve` is documented
  // as per-operation, so the value is re-read on a short TTL and after a write.
  let credentials = null
  let storeSecret = ''
  let storeSecretAt = 0
  const SECRET_TTL_MS = 60_000

  const refreshSecret = async (force = false) => {
    if (credentials === null) return
    const ref = readString(config && config.feishuAppSecretRef, '').trim()
    if (ref === '') return
    if (!force && storeSecret !== '' && Date.now() - storeSecretAt < SECRET_TTL_MS) return
    try {
      const resolved = await credentials.resolve(ref)
      const value = resolved && typeof resolved.value === 'string' ? resolved.value : ''
      if (value !== storeSecret || force) {
        debugEvent('secret-resolve', { ref, configured: value !== '', source: resolved ? String(resolved.source) : '' })
      }
      storeSecret = value
      storeSecretAt = Date.now()
    } catch (error) {
      debugEvent('secret-resolve-error', { ref, message: String(error && error.message ? error.message : error).slice(0, 200) })
    }
  }

  // One-time move of a legacy plaintext config secret into the store, so existing
  // installs keep working without re-entering anything.
  const migrateSecret = async () => {
    if (credentials === null) return
    const ref = readString(config && config.feishuAppSecretRef, '').trim()
    const legacy = readString(config && config.feishuAppSecret, '').trim()
    if (ref === '' || legacy === '') return
    try {
      const info = await credentials.describe(ref)
      if (info && info.configured) return
      await credentials.set(ref, legacy)
      storeSecret = legacy
      storeSecretAt = Date.now()
      debugEvent('secret-migrated', { ref })
    } catch (error) {
      debugEvent('secret-migrate-error', { ref, message: String(error && error.message ? error.message : error).slice(0, 200) })
    }
  }

  /** The secret to authenticate with: store first, legacy config field second. */
  const activeSecret = () => (storeSecret !== '' ? storeSecret : readString(config && config.feishuAppSecret, '').trim())

  // One-time removal of the legacy plaintext once the store provably holds the
  // same value. Every precondition is checked here: a wrong guess must never
  // rewrite the user's profile config.
  let legacyCleared = false
  const clearLegacySecret = async () => {
    if (legacyCleared || credentials === null || configEditor === null) return
    const ref = readString(config && config.feishuAppSecretRef, '').trim()
    const legacy = readString(config && config.feishuAppSecret, '').trim()
    if (ref === '' || legacy === '') return
    try {
      const info = await credentials.describe(ref)
      if (!info || info.configured !== true) return
      const resolved = await credentials.resolve(ref)
      if (!resolved || resolved.value !== legacy) return
      const entries = configEditor.entries()
      const list = Array.isArray(entries) ? entries : []
      // The loader names this entry `include:<patchId>`; older shapes carry
      // `patchId` or `name`. Match every spelling, and record what was seen when
      // nothing matches so the next run is diagnosable.
      const idOf = (item) => {
        if (!item || typeof item !== 'object') return ''
        if (typeof item.patchId === 'string' && item.patchId !== '') return item.patchId
        for (const field of ['id', 'name']) {
          const value = item[field]
          if (typeof value === 'string' && value !== '') return value
        }
        return ''
      }
      const entry = list.find((item) => {
        const id = idOf(item)
        return id === name || id === `include:${name}`
      })
      if (entry === undefined) {
        debugEvent('secret-clear-skip', { reason: 'entry-not-found', seen: list.map(idOf).slice(0, 12) })
        return
      }
      await configEditor.edit(entry, (current) => {
        if (current === null || typeof current !== 'object') return current
        const next = { ...current }
        delete next.feishuAppSecret
        return next
      })
      legacyCleared = true
      debugEvent('secret-cleared', { ref })
    } catch (error) {
      debugEvent('secret-clear-error', { ref, message: String(error && error.message ? error.message : error).slice(0, 200) })
    }
  }
  const preferences = () => ({
    completionAudio: readString(config && config.completionAudio, ''),
    interactionAudio: readString(config && config.interactionAudio, ''),
    feishuWebhook: readString(config && config.feishuWebhook, ''),
    feishuEnabled: readRef(config && config.feishuEnabled, false) === true,
    feishuBotEnabled: readRef(config && config.feishuBotEnabled, false) === true,
    feishuAppId: readString(config && config.feishuAppId, '').trim(),
    // Store first, legacy config field second, so an upgraded install keeps its
    // existing secret while a fresh one never puts it in the config.
    feishuAppSecret: activeSecret(),
    feishuAppSecretRef: readString(config && config.feishuAppSecretRef, '').trim(),
    feishuChatId: readString(config && config.feishuChatId, '').trim(),
    feishuPollSeconds: Math.min(60, Math.max(2, Number(readRef(config && config.feishuPollSeconds, 5)) || 5)),
    // Who may drive this session from the chat. Empty = nobody (fail closed).
    feishuAllowedSenders: readString(config && config.feishuAllowedSenders, '')
      .split(/[\s,;]+/)
      .map((id) => id.trim())
      .filter((id) => id !== ''),
    feishuIncludeResult: readRef(config && config.feishuIncludeResult, true) !== false,
  })

  // Keep the resolved secret fresh: one migration attempt plus a periodic
  // re-resolve, so a credential changed outside this plugin reaches the next
  // send without a restart (the reminder poller uses the same value).
  ctx.effect(() => {
    const id = setInterval(() => { void migrateSecret().then(() => refreshSecret()) }, 30_000)
    return () => clearInterval(id)
  }, 'dsh-genshin-lisa-notice: credential refresh')

  // ── Feishu assistant channel (app bot) ───────────────────────────────────  // The bot both sends the notification and collects the human's answer, so a
  // notification can be replied to in Feishu. Routing works on the sent
  // message's id: a quote-reply carries it as parent_id/root_id.
  const feishuHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  // Diagnosis trail for the reply path (the Harness stderr log may be stale or
  // rotated, so this is the record of what the plugin actually decided).
  const debugFile = join(feishuHome, 'data', 'dsh-genshin-lisa-notice', 'debug.log')
  const DEBUG_LOG_MAX = 5 * 1024 * 1024
  const debugEvent = (event, data = {}) => {
    try {
      mkdirSync(dirname(debugFile), { recursive: true })
      // One generation of rotation keeps a long-running install from filling the
      // disk (the log is always on, and the client can post into it).
      try {
        if (statSync(debugFile).size > DEBUG_LOG_MAX) renameSync(debugFile, `${debugFile}.1`)
      } catch (error) { /* no file yet: nothing to rotate */ }
      appendFileSync(debugFile, JSON.stringify({ at: new Date().toISOString(), event, ...data }) + '\n')
    } catch (error) { /* best-effort */ }
  }
  // Bound here, after `debugEvent` exists: an already-available service can run
  // this callback synchronously, and the earlier declaration order would have hit
  // the temporal dead zone.
  ctx.inject(['credentials'], (child) => {
    credentials = child.credentials
    debugEvent('credentials-ready', { bound: credentials !== null })
    // Resolve immediately once the store is bound: the reminder poller needs the
    // secret on its first tick, not 30 seconds later.
    void migrateSecret().then(() => refreshSecret(true)).then(() => clearLegacySecret())
  })
  let configEditor = null
  ctx.inject(['configEditor'], (child) => {
    configEditor = child.configEditor
    // The credentials inject may have finished before this one bound.
    void clearLegacySecret()
  })
  const routesFile = join(feishuHome, 'data', 'dsh-genshin-lisa-notice', 'feishu-routes.json')
  const routes = new Map() // feishu message_id -> { sessionId, at }
  let lastRoute = null // { sessionId, at, chatId } — fallback for a plain message
  // One cursor per chat: switching the configured chat must not make the old
  // chat's watermark hide messages in the new one.
  const cursors = new Map() // chatId -> newest create_time already processed
  let botCache = { key: '', bot: null }

  const botOf = (current) => {
    if (!current.feishuBotEnabled) return null
    if (current.feishuAppId === '' || current.feishuAppSecret === '' || current.feishuChatId === '') return null
    const key = `${current.feishuAppId}|${current.feishuAppSecret}|${current.feishuChatId}`
    if (botCache.key !== key) {
      botCache = { key, bot: createFeishuBot({ appId: current.feishuAppId, appSecret: current.feishuAppSecret, chatId: current.feishuChatId }) }
    }
    return botCache.bot
  }

  const persistRoutes = () => {
    try {
      mkdirSync(dirname(routesFile), { recursive: true })
      const payload = {
        cursors: Object.fromEntries(cursors),
        routes: Object.fromEntries(routes),
      }
      writeFile(routesFile, JSON.stringify(payload)).catch(() => {})
    } catch (error) { /* best-effort */ }
  }

  const rememberRoute = (messageId, sessionId, chatId) => {
    if (typeof messageId !== 'string' || messageId === '' || sessionId === '') return
    const at = Date.now()
    routes.set(messageId, { sessionId, at })
    lastRoute = { sessionId, at, chatId }
    if (routes.size > 500) {
      for (const key of Array.from(routes.keys()).slice(0, routes.size - 500)) routes.delete(key)
    }
    persistRoutes()
  }

  const loadRoutes = async () => {
    try {
      const state = parseRouteState(await readFile(routesFile, 'utf8'))
      for (const entry of state.routes) routes.set(entry.messageId, { sessionId: entry.sessionId, at: entry.at })
      for (const entry of state.cursors) cursors.set(entry.chatId, entry.ms)
      if (state.cursors.length === 0 && state.legacyCursor > 0) {
        // Older documents carried one cursor; attribute it to the current chat.
        cursors.set(preferences().feishuChatId, state.legacyCursor)
      }
      // The plain-message fallback survives a restart via the newest route.
      if (state.lastRoute !== null) lastRoute = { sessionId: state.lastRoute.sessionId, at: state.lastRoute.at, chatId: '' }
    } catch (error) { /* first run, or an unreadable file */ }
  }
  const routesReady = loadRoutes()

  const webhookPost = (url, body) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body })
    .then((response) => response.json().catch(() => ({})))
    .catch(() => ({ code: -1 }))

  const postWebhook = (current, payload, fallback) => {
    const url = current.feishuWebhook.trim()
    if (url === '') return
    webhookPost(url, payload).then((answer) => {
      // Feishu answers 200 with a business code; anything but 0 means the card
      // was refused (unsupported field, oversized body, …), so retry as text.
      if (answer && answer.code === 0) return
      console.error('[dsh-genshin-lisa-notice] feishu card refused, falling back to text:', answer)
      return webhookPost(url, fallback)
    }).catch((error) => {
      console.error('[dsh-genshin-lisa-notice] feishu webhook failed:', error)
    })
  }

  ctx.on('agent/turn-stopping', (payload) => {
    const sid = agentSessionId(payload && payload.agent)
    if (sid !== '') armed.add(sid)
  })

  // Waterfall: must continue the pipeline with next().
  ctx.on('tools/pre-execute', (exec, next) => {
    if (exec && exec.name === 'ask_user_question') {
      pendingInteraction += 1
      const sid = agentSessionId(exec.agent)
      const t = textsOf(sid)
      const question = extractQuestion(exec)
      const lines = []
      if (t.task !== '') lines.push('任务：' + clip(t.task, 80))
      if (question !== '') lines.push('问题：' + clip(question, 120))
      const s = lines.join('\n')
      if (s) pendingInteractionSummary = s
      // Remember what the agent is waiting on: a Feishu reply to this card must
      // answer the question, not open a new turn.
      const questions = Array.isArray(exec.arguments && exec.arguments.questions) ? exec.arguments.questions : []
      const callId = typeof exec.callId === 'string' ? exec.callId : ''
      debugEvent('pre-execute', { name: String(exec.name), sid, callId, questionCount: questions.length, ids: questions.map((item) => (item && item.id) || '') })
      if (sid !== '' && questions.length > 0) {
        pendingQuestions.set(sid, {
          callId,
          items: questions.map((item) => ({
            id: item && typeof item.id === 'string' ? item.id : '',
            labels: Array.isArray(item && item.options)
              ? item.options.map((option) => (option && typeof option.label === 'string' ? option.label : '')).filter((labelText) => labelText !== '')
              : [],
          })),
        })
      }
      // An approval/plan-review ask can only be settled at the keyboard, so the
      // card must not invite a reply that could be mistaken for consent.
      const approvalAsk = questions.some((item) => {
        const intent = item && item.intent
        return intent !== undefined && intent !== null && (intent.kind === 'approval' || intent.kind === 'plan-review')
      })
      sendFeishuCard({ kind: 'interaction', task: t.task, question, sessionId: sid, uiOnly: approvalAsk })
    }
    return next()
  })

  // Track each session's latest user task text and assistant result text as
  // events flow; `session/event` fires for every committed session event and
  // root listeners receive them all.
  ctx.on('session/event', (session, event) => {
    const sid = session && typeof session.id === 'string' ? session.id : ''
    if (sid === '' || !event || !event.data) return
    const entry = sessionTexts.get(sid) || { task: '', result: '' }
    if (event.type === 'user/message') {
      const cleaned = cleanUserText(textOf(event.data.content))
      // Keep the previous task when this message was runtime context only.
      if (cleaned !== '') entry.task = cleaned
    } else if (event.type === 'assistant/message') {
      const r = textOf(event.data && event.data.message && event.data.message.content)
      if (r) entry.result = r
    } else if (String(event.type).indexOf('request') !== -1) {
      // Capture the model the turn actually ran on; record the shape when it
      // cannot be read so a future change is diagnosable.
      const found = modelOfPayload(event.data)
      if (found !== null) {
        sessionModels.set(sid, found)
      } else {
        const data = event.data !== null && typeof event.data === 'object' ? event.data : {}
        const header = data.header !== null && typeof data.header === 'object' ? data.header : {}
        debugEvent('request-event', {
          type: String(event.type),
          keys: Object.keys(data),
          headerKeys: Object.keys(header),
          configKeys: header.config !== null && typeof header.config === 'object' ? Object.keys(header.config) : [],
        })
      }
    }
    sessionTexts.set(sid, entry)
  })

  // Drop a session's captured state once it leaves the store.
  ctx.on('session/disposed', (session) => {
    const sid = session && typeof session.id === 'string' ? session.id : ''
    if (sid === '') return
    sessionTexts.delete(sid)
    sessionModels.delete(sid)
    armed.delete(sid)
    failures.delete(sid)
    reportedTurn.delete(sid)
  })

  // Completion alert for the exact session that just went idle. The count and
  // the summary are collected together here, so each completed session owns
  // its own entry instead of overwriting a shared slot.
  ctx.on('agent/status', (payload) => {
    if (!payload || payload.status !== 'idle') return
    const sid = agentSessionId(payload.agent)
    if (sid === '' || !armed.has(sid)) return
    armed.delete(sid)
    const t = textsOf(sid)
    const lines = []
    if (t.task !== '') lines.push('任务：' + clip(t.task, 80))
    if (t.result !== '') lines.push('结果：' + clip(t.result, 200))
    const s = lines.join('\n')
    pendingCompletion += 1
    pendingSummaries.push(s)
    sendFeishuCard({ kind: 'completion', task: t.task, result: t.result, sessionId: sid })
  })

  // Capture the concrete cause of one failed model-request attempt (429, 5xx,
  // network, quota, …). Waterfall: delegate to the retry pipeline with next()
  // and never claim recovery ourselves.
  ctx.on('agent/request-error', (payload, next) => {
    try {
      const sid = agentSessionId(payload && payload.agent)
      const failure = payload && payload.failure
      if (sid !== '' && failure) {
        failures.set(sid, {
          status: typeof failure.status === 'number' ? failure.status : undefined,
          code: typeof failure.code === 'string' ? failure.code : '',
          message: typeof failure.message === 'string' ? failure.message : '',
          at: Date.now(),
        })
      }
    } catch (error) {
      // Capture is best-effort; the retry pipeline must still run.
    }
    return next()
  })

  // A step or turn errored — the case that stayed silent before. Report it on the
  // same channels as a completion, with the captured cause when there is one.
  ctx.on('agent/error', (payload) => {
    if (!payload) return
    const sid = agentSessionId(payload.agent)
    const turn = typeof payload.turn === 'number' ? payload.turn : -1
    // One alert per failed turn: a retried step must not spam the channel.
    if (sid !== '' && reportedTurn.get(sid) === turn) return
    if (sid !== '') reportedTurn.set(sid, turn)
    const captured = sid !== '' ? failures.get(sid) : undefined
    if (sid !== '') failures.delete(sid)
    let detail = describeFailure({ failure: captured, error: payload.error })
    if (detail === '') detail = '未捕获到具体错误信息（可能是网络中断或进程被中断）'
    const t = textsOf(sid)
    pendingFailure += 1
    const lines = []
    if (t.task !== '') lines.push('任务：' + clip(t.task, 80))
    lines.push('原因：' + clip(detail.replace(/\s*\n\s*/g, ' / '), 200))
    pendingFailureSummaries.push(lines.join('\n'))
    sendFeishuCard({ kind: 'failure', task: t.task, failure: detail, sessionId: sid })
  })

  // This bundle ships its own configuration page — the browser half registers
  // it on the Plugins page (`plugins.bundle.config`, keyed by package name) —
  // so the schema-derived generic page stays off. Optional child: the plugin
  // runs without a settings service.
  ctx.inject(['settings'], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
  })

  // Feishu/Lark custom-bot delivery: a Card JSON 2.0 message built by
  // ./feishu-card.js, which renders markdown tables as native tables and keeps
  // the payload inside the webhook body budget. A refused card falls back to a
  // plain-text message.
  //
  // Labels: a notification reads much better as "workspace · title" than as an
  // opaque id, so each send first resolves one through `sessionQuery` (cached,
  // since a title rarely changes mid-flight).
  let sessionQuery = null
  ctx.inject(['sessionQuery'], (child) => { sessionQuery = child.sessionQuery })
  // A reply to a question card must answer the pending question, not queue a new
  // turn: record what the agent is waiting on, per session.
  let userQuestions = null
  ctx.inject(['userQuestions'], (child) => {
    userQuestions = child.userQuestions
    debugEvent('userQuestions-ready', { bound: userQuestions !== null })
  })
  const pendingQuestions = new Map() // sessionId -> { callId, items: [{ id, labels: [] }] }
  // Open questions live only inside the `user-questions/request` waterfall: the
  // service's `answer()` refuses them (`state !== 'continued'`). Register our own
  // answerer there and race it against the DSH UI, so a Feishu reply can settle
  // the question while the in-app card keeps working.
  const questionWaiters = new Map() // sessionId -> { request, settle, done }
  const ANSWER_WAIT_MS = 30 * 60 * 1000

  ctx.on('user-questions/request', (request, next) => {
    const sid = agentSessionId(request && request.agent)
    const questions = request && Array.isArray(request.questions) ? request.questions : []
    // Permission / plan approvals are decisions the local human must make at the
    // keyboard. A chat message must never stand in for that click, so those asks
    // go straight to the DSH UI.
    const needsUi = questions.some((question) => {
      const intent = question && question.intent
      return intent !== undefined && intent !== null && (intent.kind === 'approval' || intent.kind === 'plan-review')
    })
    if (needsUi) {
      debugEvent('question-ui-only', { sid, kinds: questions.map((question) => (question && question.intent ? String(question.intent.kind) : '')) })
      return next()
    }
    if (sid === '' || botOf(preferences()) === null) {
      debugEvent('question-passthrough', { sid, reason: sid === '' ? 'no-session' : 'assistant-off' })
      return next()
    }
    const ui = next()
    const waiter = { request, settle: null, done: false, timer: null }
    const viaFeishu = new Promise((resolve) => { waiter.settle = resolve })
    const finish = () => {
      if (waiter.done) return
      waiter.done = true
      if (waiter.timer !== null) clearTimeout(waiter.timer)
      if (questionWaiters.get(sid) === waiter) questionWaiters.delete(sid)
    }
    waiter.timer = setTimeout(finish, ANSWER_WAIT_MS)
    questionWaiters.set(sid, waiter)
    debugEvent('question-wait', {
      sid,
      callId: request && request.wait ? String(request.wait.callId) : '',
      questionCount: request && Array.isArray(request.questions) ? request.questions.length : 0,
    })
    return Promise.race([ui, viaFeishu]).then(
      (answer) => { finish(); return answer },
      (error) => { finish(); throw error },
    )
  }, { global: true })

  /**
   * Build the service's answer batch from one plain-text reply.
   *
   * A batch reply may answer several questions: when the number of non-empty
   * lines matches the number of questions they map one-to-one (line N answers
   * question N); otherwise the whole text is applied to each question.
   */
  const answersFromText = (questions, text) => {
    const list = Array.isArray(questions) ? questions : []
    const raw = String(text ?? '')
    const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '')
    const perLine = list.length > 1 && lines.length === list.length ? lines : null
    // A live request carries `options[].label`; the recorded pending entry keeps a
    // flat `labels` array. Accept either.
    const labelsOf = (question) => {
      if (!question) return []
      if (Array.isArray(question.options)) {
        return question.options.map((option) => (option && typeof option.label === 'string' ? option.label : '')).filter((label) => label !== '')
      }
      if (Array.isArray(question.labels)) return question.labels.filter((label) => typeof label === 'string' && label !== '')
      return []
    }
    return {
      answers: list.map((question, index) => {
        const value = perLine !== null ? perLine[index] : raw
        const labels = labelsOf(question)
        // Prefer an exact option match: "不要" must not settle on "要" just
        // because it contains it.
        const exact = labels.find((label) => value === label)
        const partial = exact === undefined ? labels.find((label) => label !== '' && value.includes(label)) : undefined
        const hit = exact !== undefined ? exact : partial
        return hit !== undefined
          ? { id: String(question.id), selected: [hit] }
          : { id: String(question.id), selected: [], custom: value }
      }),
    }
  }

  const labels = new Map() // sessionId -> { label, at }
  const LABEL_TTL_MS = 10 * 60 * 1000

  const resolveLabel = async (sessionId) => {
    if (sessionId === '') return ''
    const cached = labels.get(sessionId)
    if (cached !== undefined && Date.now() - cached.at < LABEL_TTL_MS) return cached.label
    let label = ''
    if (sessionQuery !== null) {
      try {
        const snapshot = await sessionQuery.readTitleSnapshot(sessionId)
        const cwd = snapshot && snapshot.session ? snapshot.session.cwd : ''
        const title = snapshot && snapshot.title ? snapshot.title.title : ''
        label = formatSessionLabel({ cwd, title, sessionId })
      } catch (error) {
        label = ''
      }
    }
    if (label === '') label = formatSessionLabel({ sessionId })
    labels.set(sessionId, { label, at: Date.now() })
    return label
  }

  // `provider/model` when known; a bare model id is enough otherwise.
  const modelOf = (sessionId) => {
    const entry = sessionId !== '' ? sessionModels.get(sessionId) : undefined
    if (entry === undefined) return ''
    return entry.provider === '' ? entry.model : `${entry.provider}/${entry.model}`
  }

  // Fallback when no request event was observed (a fresh process, or a log-only
  // event): read the session log once and take its newest request header.
  const resolveModel = async (sessionId) => {
    const known = modelOf(sessionId)
    if (known !== '' || sessionId === '' || sessionQuery === null) return known
    try {
      const log = await sessionQuery.readSession(sessionId)
      const events = log && Array.isArray(log.events) ? log.events : []
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index]
        if (!event || String(event.type).indexOf('request') === -1) continue
        const found = modelOfPayload(event.data)
        if (found !== null) {
          sessionModels.set(sessionId, found)
          return found.provider === '' ? found.model : `${found.provider}/${found.model}`
        }
      }
    } catch (error) {
      /* leave the model off the card rather than failing the notification */
    }
    return ''
  }

  const sendFeishuCard = ({ kind, task = '', result = '', question = '', failure = '', sessionId = '', uiOnly = false }) => {
    Promise.all([resolveLabel(sessionId).catch(() => formatSessionLabel({ sessionId })), resolveModel(sessionId)])
      .then((pair) => deliverFeishuCard({
        kind, task, result, question, failure, sessionId, uiOnly,
        sessionLabel: pair[0], model: pair[1],
      }))
      .catch((error) => console.error('[dsh-genshin-lisa-notice] feishu send failed:', error))
  }

  const deliverFeishuCard = ({ kind, task = '', result = '', question = '', failure = '', sessionId = '', sessionLabel = '', model = '', uiOnly = false }) => {
    const current = preferences()
    // The app bot is preferred: only it can carry a reply back into the session.
    const bot = botOf(current)
    const { payload, fallback } = buildFeishuCard({
      kind, task, result, question, failure, sessionId, sessionLabel, model,
      replyable: bot !== null, uiOnly, includeBody: current.feishuIncludeResult,
    })
    if (bot !== null) {
      let card = null
      try { card = JSON.parse(payload).card } catch (error) { card = null }
      if (card !== null) {
        bot.send({ msgType: 'interactive', content: card })
          .then((sent) => rememberRoute(sent.messageId, sessionId, current.feishuChatId))
          .catch((error) => {
            console.error('[dsh-genshin-lisa-notice] feishu bot send failed, trying the webhook:', error)
            if (current.feishuEnabled) postWebhook(current, payload, fallback)
          })
        return
      }
    }
    if (!current.feishuEnabled) return
    postWebhook(current, payload, fallback)
  }

  // Poll the assistant chat for human replies and feed them back into the
  // session that produced the notification. `agents.get` only finds sessions
  // that are currently live; a reply for a closed session is answered in Feishu
  // rather than dropped silently.
  ctx.inject(['agents'], (child) => {
    let lastPollAt = 0
    let lastDeniedReplyAt = 0
    let polling = false
    // The cursor advances only after a batch is processed, so a failed poll can
    // replay a few messages; remember what was already delivered.
    const processed = new Set()

    const deliver = async (bot, item) => {
      const messageId = typeof item.message_id === 'string' ? item.message_id : ''
      if (messageId !== '') {
        if (processed.has(messageId)) return
        processed.add(messageId)
        if (processed.size > 500) {
          for (const key of Array.from(processed).slice(0, processed.size - 500)) processed.delete(key)
        }
      }
      const text = messageText(item)
      if (text === '') return
      const target = pickRoute({
        text,
        parentId: typeof item.parent_id === 'string' ? item.parent_id : '',
        rootId: typeof item.root_id === 'string' ? item.root_id : '',
        routes,
        lastRoute,
      })
      if (target === null) return
      const label = await resolveLabel(target.sessionId)
      const agent = child.agents.get(target.sessionId)
      if (agent === undefined) {
        await bot.reply(item.message_id, { content: { text: `会话「${label}」当前没有打开，消息未送达。请先在 DSH 里打开该会话再回复。` } }).catch(() => {})
        return
      }
      // `#会话号` is routing syntax, not something the model should read.
      const delivered = stripTargetToken(text)

      // A pending question takes priority: answering it resumes the blocked turn,
      // whereas `followup` would only queue another turn behind a stuck one.
      const pending = pendingQuestions.get(target.sessionId)
      const waiter = questionWaiters.get(target.sessionId)
      debugEvent('deliver', {
        sid: target.sessionId,
        parent: typeof item.parent_id === 'string' ? item.parent_id : '',
        hasWaiter: waiter !== undefined && waiter.done !== true,
        hasPending: pending !== undefined,
        pendingCallId: pending === undefined ? '' : pending.callId,
        pendingItems: pending === undefined ? 0 : pending.items.length,
        userQuestionsBound: userQuestions !== null,
        text: delivered.slice(0, 40),
      })

      // 1) An open question waiting inside the waterfall: settle it here.
      if (waiter !== undefined && waiter.done !== true) {
        const answers = answersFromText(waiter.request.questions, delivered)
        waiter.settle(answers)
        debugEvent('answer-waiter', { sid: target.sessionId, answers })
        await bot.reply(item.message_id, { content: { text: `✅ 已回答问题（${label}）` } }).catch(() => {})
        return
      }

      // 2) A question that outlived its foreground wait (`continued`) is answered
      //    through the service instead.
      if (pending !== undefined && pending.callId !== '' && pending.items.length > 0 && userQuestions !== null) {
        // Same reply→answers mapping as the waterfall path, one per question.
        const answers = answersFromText(pending.items, delivered).answers
        try {
          const accepted = userQuestions.answer(agent, pending.callId, { answers })
          debugEvent('answer-attempt', { callId: pending.callId, accepted, answers })
          if (accepted === true) {
            await bot.reply(item.message_id, { content: { text: `✅ 已回答问题（${label}）` } }).catch(() => {})
            return
          }
        } catch (error) {
          debugEvent('answer-error', { callId: pending.callId, message: String(error && error.message ? error.message : error) })
          console.error('[dsh-genshin-lisa-notice] answering the question from Feishu failed:', error)
        }
        // The question is no longer continued — treat the text as a normal message.
        pendingQuestions.delete(target.sessionId)
      }

      try {
        agent.followup({
          id: `feishu-${item.message_id || Date.now()}`,
          role: 'user',
          content: [{ type: 'text', text: delivered }],
          source: { kind: 'user' },
        })
        await bot.reply(item.message_id, { content: { text: `✅ 已送入会话「${label}」` } }).catch(() => {})
      } catch (error) {
        console.error('[dsh-genshin-lisa-notice] feishu reply delivery failed:', error)
        const reason = String(error && error.message ? error.message : error).slice(0, 120)
        await bot.reply(item.message_id, { content: { text: `⚠️ 送入会话「${label}」失败：${reason}` } }).catch(() => {})
      }
    }

    const pollOnce = async () => {
      await routesReady
      const current = preferences()
      const bot = botOf(current)
      if (bot === null) return
      const chatId = current.feishuChatId
      const nowMs = Date.now()
      const cursor = cursors.get(chatId) || 0
      if (cursor === 0) {
        // First run for this chat: start from now so old history is never replayed.
        cursors.set(chatId, nowMs)
        persistRoutes()
        return
      }
      const startSec = Math.max(0, Math.floor(cursor / 1000) - 5)
      const items = await bot.list({ startTimeSec: startSec, pageSize: 20 })
      const fresh = []
      const denied = []
      let newest = cursor
      for (const item of items) {
        if (!item || typeof item !== 'object') continue
        const created = Number(item.create_time) || 0
        if (created > newest) newest = created
        if (created <= cursor) continue
        if (item.deleted === true) continue
        const sender = item.sender
        if (!sender || sender.sender_type !== 'user') continue
        // Fail closed: only an allow-listed sender may drive a session. An empty
        // allow-list means nobody, so enabling the assistant cannot silently hand
        // the whole group control of the agent.
        const senderId = typeof sender.id === 'string' ? sender.id : ''
        if (senderId === '' || current.feishuAllowedSenders.indexOf(senderId) === -1) {
          denied.push({ item, senderId })
          continue
        }
        fresh.push(item)
      }
      fresh.sort((a, b) => (Number(a.create_time) || 0) - (Number(b.create_time) || 0))
      for (const item of fresh) await deliver(bot, item)
      // Tell a refused sender why nothing happened, at most once a minute so a
      // noisy chat cannot turn this into a reply loop.
      if (denied.length > 0) {
        debugEvent('denied', { count: denied.length, senders: denied.map((entry) => entry.senderId).slice(0, 5) })
        if (Date.now() - lastDeniedReplyAt > 60_000) {
          lastDeniedReplyAt = Date.now()
          const who = denied[0].senderId !== '' ? denied[0].senderId : '未知（未能读取发送者 id）'
          // The refusal has to be actionable on its own: the person reading it
          // needs to know both which id to add and where to add it.
          const notice = [
            current.feishuAllowedSenders.length === 0
              ? '⛔ 尚未配置允许的发送者，这条消息没有执行。'
              : '⛔ 发送者未授权，这条消息没有执行。',
            `发送者 open_id：${who}`,
            '',
            '如需放行，请在这个会话所属的 DSH 里配置：',
            '设置 → 「Genshin 通知提醒」→ 选「飞书助手（可回复）」',
            `→ 在「允许的发送者 open_id」中填入 ${who}（多个用英文逗号分隔）→ 点「确认」`,
            '',
            '配置后立即生效，无需重启。',
          ].join('\n')
          await bot.reply(denied[0].item.message_id, { content: { text: notice } }).catch(() => {})
        }
      }
      if (newest !== cursor) {
        cursors.set(chatId, newest)
        persistRoutes()
      }
    }

    const tick = () => {
      const current = preferences()
      if (botOf(current) === null) return
      const nowMs = Date.now()
      if (nowMs - lastPollAt < current.feishuPollSeconds * 1000) return
      if (polling) return
      lastPollAt = nowMs
      polling = true
      pollOnce()
        .catch((error) => console.error('[dsh-genshin-lisa-notice] feishu poll failed:', error))
        .finally(() => { polling = false })
    }

    let timer = null
    child.effect(() => {
      timer = setInterval(tick, 1000)
      return () => {
        if (timer !== null) clearInterval(timer)
        timer = null
      }
    })
  })

  ctx.inject(['webServer'], (host) => {
    const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
    const storageDir = join(dshHome, 'data', 'dsh-genshin-lisa-notice')

    const resolveAudio = (value, field) => {
      const fallback = assetPath(DEFAULT_VOICES[field])
      const v = typeof value === 'string' ? value.trim() : ''
      if (v === '') return fallback
      const builtin = assetPath(v)
      if (existsSync(builtin)) return builtin
      // A custom path is only honoured inside this plugin's own upload directory,
      // must be an mp3, and must not escape that directory. Otherwise an edited
      // config could turn this route into a reader for arbitrary files.
      if (v.toLowerCase().endsWith('.mp3') === false) return fallback
      let resolved = ''
      try {
        resolved = resolve(v)
      } catch (error) {
        return fallback
      }
      const rel = relative(storageDir, resolved)
      if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return fallback
      return existsSync(resolved) ? resolved : fallback
    }

    const serveAudio = async (res, target) => {
      // Which file a playback actually got is the only way to answer "did my new
      // voice take effect?" from the host side.
      debugEvent('serve-audio', { file: String(target).split(/[\\/]/).pop(), at: Date.now() })
      try {
        const bytes = await readFile(target)
        res.writeHead(200, {
          'content-type': 'audio/mpeg',
          'content-length': String(bytes.length),
          'cache-control': 'no-store',
        })
        res.end(bytes)
      } catch (error) {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
        }
        res.end('audio unavailable')
      }
    }

    // Strict origin check for state-changing routes: a browser always sends
    // `Origin` on POST, so requiring it costs the real client nothing while a
    // forged cross-site form post (which omits it) is refused.
    const sameOriginStrict = (req) => {
      const origin = req.headers.origin
      const host = req.headers.host
      if (typeof origin !== 'string' || origin === '' || typeof host !== 'string') return false
      try {
        return new URL(origin).host === host
      } catch {
        return false
      }
    }

    // Every plugin route the browser half calls carries this header. It cannot be
    // set by a cross-site `no-cors`/simple request, so a hostile page can neither
    // drain `/poll` (which would silence alerts) nor post uploads; a local
    // process could still forge it, and is out of scope for an in-process HTTP
    // server that any same-user process can reach anyway.
    const CLIENT_HEADER = 'x-dgn-client'
    const guard = (req, res, method, options = {}) => {
      if (req.method !== method) {
        res.writeHead(405, { allow: method })
        res.end()
        return false
      }
      if (req.headers[CLIENT_HEADER] !== '1') {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('forbidden')
        return false
      }
      if (method === 'POST' && options.origin !== false && !sameOriginStrict(req)) {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('untrusted origin')
        return false
      }
      return true
    }

    const readBody = async (req, res) => {
      const chunks = []
      let total = 0
      for await (const chunk of req) {
        total += chunk.length
        if (total > MAX_UPLOAD_BYTES) {
          if (!res.headersSent) {
            res.writeHead(413, { 'content-type': 'text/plain; charset=utf-8' })
          }
          res.end('upload too large')
          return null
        }
        chunks.push(chunk)
      }
      return Buffer.concat(chunks)
    }

    host.effect(() => {
      const disposers = [
        host.webServer.register({
          kind: 'exact',
          path: '/dsh-genshin-lisa-notice/voices',
          handler: (req, res) => {
            if (!guard(req, res, 'GET')) return
            res.writeHead(200, {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
            })
            res.end(JSON.stringify({
              voices: builtinKeys.map((k) => ({ key: k, label: labelOf(k) })),
              defaults: DEFAULT_VOICES,
            }))
          },
        }),
        host.webServer.register({
          kind: 'exact',
          path: '/dsh-genshin-lisa-notice/voice.mp3',
          handler: (req, res) => {
            const key = new URL(req.url, 'http://localhost').searchParams.get('key') ?? ''
            // Preview one packaged voice by key; never serves an arbitrary path.
            if (!builtinKeys.includes(key)) {
              res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
              res.end('unknown voice')
              return
            }
            return serveAudio(res, assetPath(key))
          },
        }),
        host.webServer.register({
          kind: 'exact',
          path: '/dsh-genshin-lisa-notice/alert.mp3',
          handler: (req, res) => serveAudio(res, resolveAudio(preferences().completionAudio, 'completion')),
        }),
        host.webServer.register({
          kind: 'exact',
          path: '/dsh-genshin-lisa-notice/interaction.mp3',
          handler: (req, res) => serveAudio(res, resolveAudio(preferences().interactionAudio, 'interaction')),
        }),
        host.webServer.register({
          kind: 'exact',
          path: '/dsh-genshin-lisa-notice/upload',
          handler: async (req, res) => {
            if (!guard(req, res, 'POST')) return
            const kind = new URL(req.url, 'http://localhost').searchParams.get('kind')
            if (kind !== 'completion' && kind !== 'interaction') {
              res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
              res.end('kind must be completion or interaction')
              return
            }
            const declared = Number(req.headers['content-length'])
            if (Number.isFinite(declared) && declared > MAX_UPLOAD_BYTES) {
              res.writeHead(413, { 'content-type': 'text/plain; charset=utf-8' })
              res.end('upload too large')
              return
            }
            try {
              const bytes = await readBody(req, res)
              if (bytes === null) return
              if (bytes.length === 0) {
                res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
                res.end('empty body')
                return
              }
              mkdirSync(storageDir, { recursive: true })
              const filePath = join(storageDir, `${kind}-${Date.now()}.mp3`)
              await writeFile(filePath, bytes)
              // The browser half writes the returned path into this entry's
              // `completionAudio`/`interactionAudio` field through the shared
              // configuration form, which owns the revision fence.
              res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
              res.end(JSON.stringify({ ok: true, path: filePath }))
            } catch (error) {
              console.error('[dsh-genshin-lisa-notice] upload failed:', error)
              if (!res.headersSent) {
                res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
              }
              res.end('upload failed')
            }
          },
        }),
        // Client-side diagnostics: the browser half cannot write the host log, so
        // a form commit reports what it attempted and what the host answered.
        host.webServer.register({
          kind: 'exact',
          path: '/dsh-genshin-lisa-notice/client-diag',
          handler: async (req, res) => {
            if (!guard(req, res, 'POST')) return
            try {
              const bytes = await readBody(req, res)
              if (bytes !== null) debugEvent('client', { raw: Buffer.from(bytes).toString('utf8').slice(0, 2000) })
            } catch (error) { /* best-effort */ }
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
            res.end('{"ok":true}')
          },
        }),
        // Write-only credential storage for the App Secret: the value lands in the
        // DSH credential store, never in this bundle's config.
        host.webServer.register({
          kind: 'exact',
          path: '/dsh-genshin-lisa-notice/secret',
          handler: async (req, res) => {
            if (!guard(req, res, 'POST')) return
            const reply = (status, body) => {
              res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
              res.end(JSON.stringify(body))
            }
            const bytes = await readBody(req, res)
            if (bytes === null) return
            let payload = null
            try {
              payload = JSON.parse(Buffer.from(bytes).toString('utf8'))
            } catch (error) {
              payload = null
            }
            const value = payload && typeof payload.value === 'string' ? payload.value.trim() : ''
            const ref = preferences().feishuAppSecretRef
            if (credentials === null) {
              reply(503, { ok: false, error: 'credential service unavailable' })
              return
            }
            if (ref === '') {
              reply(400, { ok: false, error: 'feishuAppSecretRef is empty' })
              return
            }
            try {
              // An empty value clears the stored credential (set() rejects blank).
              if (value === '') await credentials.unset(ref)
              else await credentials.set(ref, value)
              await refreshSecret(true)
              const info = await credentials.describe(ref)
              debugEvent('secret-write', { ref, cleared: value === '', configured: info.configured })
              reply(200, { ok: true, configured: info.configured === true, masked: info.masked || '', ref })
            } catch (error) {
              reply(500, { ok: false, error: String(error && error.message ? error.message : error).slice(0, 200) })
            }
          },
        }),
        host.webServer.register({
          kind: 'exact',
          path: '/dsh-genshin-lisa-notice/secret-status',
          handler: async (req, res) => {
            if (!guard(req, res, 'GET')) return
            const reply = (status, body) => {
              res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
              res.end(JSON.stringify(body))
            }
            const ref = preferences().feishuAppSecretRef
            try {
              if (credentials === null || ref === '') {
                reply(200, { ok: true, configured: false, masked: '', ref, available: credentials !== null })
                return
              }
              const info = await credentials.describe(ref)
              reply(200, { ok: true, configured: info.configured === true, masked: info.masked || '', ref, available: true })
            } catch (error) {
              reply(500, { ok: false, error: String(error && error.message ? error.message : error).slice(0, 200) })
            }
          },
        }),
        host.webServer.register({
          kind: 'exact',
          path: '/dsh-genshin-lisa-notice/poll',
          handler: async (req, res) => {
            if (!guard(req, res, 'GET')) return
            const completion = pendingCompletion
            const interaction = pendingInteraction
            const failure = pendingFailure
            const summaries = pendingSummaries
            const interactionSummary = pendingInteractionSummary
            const failureSummaries = pendingFailureSummaries.splice(0, pendingFailureSummaries.length)
            pendingCompletion = 0
            pendingInteraction = 0
            pendingFailure = 0
            pendingSummaries = []
            pendingInteractionSummary = ''
            res.writeHead(200, {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
            })
            res.end(JSON.stringify({ completion, interaction, failure, summaries, interactionSummary, failureSummaries, interactionAudio: true }))
          },
        }),
      ]
      return () => {
        for (const dispose of disposers) dispose()
      }
    }, 'dsh-genshin-lisa-notice: http routes')
  })
}

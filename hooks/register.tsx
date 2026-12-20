import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

const isPaused = atom({ plugin: 'auto-voice', key: 'isPaused' } as const, false)
const voiceChoice = atom({ plugin: 'auto-voice', key: 'voice' } as const, null)
const isSpeaking = atom({ plugin: 'auto-voice', key: 'isSpeaking' } as const, false)
const isActive = atom({ plugin: 'auto-voice', key: 'isActive' } as const, false)
const marker = atom({ plugin: 'auto-voice', key: 'marker' } as const, '')
const isMuted = atom({ plugin: 'auto-voice', key: 'isMuted' } as const, false)
const isTipShown = atom({ plugin: 'auto-voice', key: 'isTipShown' } as const, false)
const volume = atom({ plugin: 'auto-voice', key: 'volume' } as const, 1)
const isVolumeOpen = atom({ plugin: 'auto-voice', key: 'isVolumeOpen' } as const, false)
const isSettingsOpen = atom({ plugin: 'auto-voice', key: 'isSettingsOpen' } as const, false)
const isAskOnly = atom({ plugin: 'auto-voice', key: 'isAskOnly' } as const, true)

const VOICE_SETTINGS = 'x-apple.systempreferences:com.apple.Accessibility-Settings.extension?SpokenContent'
const TIP_KEY = 'voiceTipDismissed'
const VOLUME_KEY = 'volume'
const ONLY_ASK_KEY = 'onlyReadAsk' // on: stay quiet while Claude works, and read only when it asks
const MUTED_KEY = 'mutedChats' // ids of the chats that are muted, newest last
const MUTED_MAX = 300 // the oldest are forgotten past this many

// System default, then up to four natural-sounding voices found on this Mac: Siri voices and the
// Premium or Enhanced ones from System Settings. The older robotic voices are left out.
const MAX_NATURAL = 4
let voices = ['System default']
let hasListed = false

const shortName = (voice: string) => voice.replace(/\s*\(.*\)\s*$/, '')

// Voices macOS itself marks Premium or Enhanced. `say` does not always put that in the name (the Tara
// voice is listed as plain "Tara"), so the system is asked, as "name|locale".
const ASK_NATURAL = [
  "ObjC.import('AppKit')",
  'const all = $.NSSpeechSynthesizer.availableVoices, out = []',
  'for (let i = 0; i < all.count; i++) {',
  '  const id = all.objectAtIndex(i)',
  '  if (!/[.](premium|enhanced)([.]|$)/i.test(id.js)) continue',
  '  const at = $.NSSpeechSynthesizer.attributesForVoice(id)',
  "  out.push(at.objectForKey('VoiceName').js + '|' + at.objectForKey('VoiceLocaleIdentifier').js)",
  '}',
  'JSON.stringify(out)',
].join('\n')

async function markedNatural($: EngineInterface): Promise<Set<string>> {
  try {
    const out = await $.process.run(['osascript', '-l', 'JavaScript', '-e', ASK_NATURAL], { timeoutMs: 5000 })
    const list = JSON.parse(out.stdout) as string[]
    return new Set(list.map(entry => shortName(entry.split('|')[0] ?? '') + '|' + (entry.split('|')[1] ?? '')))
  } catch {
    return new Set()
  }
}

async function listVoices($: EngineInterface) {
  if (hasListed) return
  hasListed = true
  try {
    const out = await $.process.run(['say', '-v', '?'])
    const listed: { name: string; locale: string; note: string }[] = []
    for (const line of out.stdout.split('\n')) {
      const m = line.match(/^(.+?)\s+(en_[A-Z]+)\s+#(.*)$/)
      const name = m?.[1]?.trim()
      if (name) listed.push({ name, locale: m?.[2] ?? '', note: m?.[3] ?? '' })
    }
    const marked = await markedNatural($)
    const key = (voice: { name: string; locale: string }) => shortName(voice.name) + '|' + voice.locale
    const isTagged = (name: string) => /\((Premium|Enhanced)\)/.test(name)
    const tagged = new Set(listed.filter(v => isTagged(v.name)).map(key)) // a plain twin of these is the basic one
    const found = [
      ...new Set(
        listed
          .filter(v => isTagged(v.name) || /Siri/.test(v.note) || (marked.has(key(v)) && !tagged.has(key(v))))
          .map(v => v.name),
      ),
    ]
    // A voice named in the settings is kept, natural or not, as long as this Mac has it.
    if (!found.includes(defaultVoice) && listed.some(v => v.name === defaultVoice)) found.unshift(defaultVoice)
    voices = ['System default', ...found.slice(0, MAX_NATURAL)]
  } catch {
    hasListed = false
  }
  const chosen = await read($, voiceChoice)
  if (chosen !== null && !voices.includes(chosen)) await update($, voiceChoice, () => null)
  const hasDismissed = await $.store.get(TIP_KEY).then(v => v === true, () => false)
  await update($, isTipShown, () => voices.length - 1 < MAX_NATURAL && !hasDismissed)
  if (!voices.includes(defaultVoice)) defaultVoice = 'System default'
}

// ---- Text as it is said ----
//
// The voice pauses at punctuation, so the text has to carry it. A heading, a list item or a table row
// has none of its own, and joined into one line they run together without a breath: each gets a full
// stop. Markdown signs are taken out, but hyphens stay, so "3-4 days" and "-5" are still read right.
const RULE_LINE = /^\s*(?:([-*_])(?:\s*\1){2,}|\|?[\s:|-]*-[\s:|-]*\|[\s:|-]*)\s*$/ // a divider, or a table's
const ITEM_LINE = /^\s*(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|\|)/ // a heading, list item or table row

// ---- Technical text, said plainly ----
//
// A path, a commit code, a long id or a shell command is not read out symbol by symbol: it is said
// the way a person would say it. Ordinary numbers, dates, money, ranges and minus signs stay as
// they are, for the voice to read.
const NUMBER_WORDS = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten']
const numberWord = (n: number) => NUMBER_WORDS[n - 1] ?? String(n)

const commandHead = /^(?:npm|npx|yarn|pnpm|bun|node|deno|git|gh|brew|pip3?|python3?|curl|wget|docker|kubectl|cargo|make|cd|ls|mkdir|rmdir|rm|cp|mv|cat|echo|export|sudo|pkill|say|defaults|osascript|taskpolicy|afplay)$/
const commandSub = /^(?:plugin|mcp|config|doctor|update|install|auth|setup-token|--version|-v)$/

function isShellCommand(text: string): boolean {
  const words = text.trim().split(/\s+/).filter(Boolean)
  if (words.length < 2) return false
  const head = words[0] ?? ''
  if (head === 'claude') return commandSub.test(words[1] ?? '')
  return commandHead.test(head)
}

const COMMAND_STOP = '(?:and|or|but|then|so|to|for|with|from|in|on|at|by|of|the|a|an|is|are|was|were|be|been|being|it|this|that|these|those|will|would|can|could|should|may|might|must|do|does|did|has|have|had|if|when|while|after|before|until|because|as|than|too|also|just|now|here|there|you|your|we|our|i|me|my|he|she|they|them|his|her|their|not|no|yes|please|up|down|out|off|over|back|about|like|more|less|some|any|all|each|every|first|last|new|old)'
// A command argument: one word, a flag or a path; no trailing punctuation goes with it.
const COMMAND_ARG = `(?:(?!(?:${COMMAND_STOP})\\b)[A-Za-z0-9_@/:+=-](?:[A-Za-z0-9_.@/:+=-]*[A-Za-z0-9_@/+=@-])?)`
const COMMAND_TAIL = `(?:\\s+${COMMAND_ARG})*`
const commandWithSubs = (heads: string, subs: string) => `${heads}\\s+(?:${subs})\\b`
const PLAIN_COMMAND = new RegExp(
  '(?:' +
    [
      'claude\\s+(?:plugin|mcp|config|doctor|update|install|auth|setup-token|--version|-v)\\b',
      commandWithSubs('npm|npx|yarn|pnpm|bun', 'install|i|add|remove|rm|uninstall|run|test|start|build|create|init|publish|pack|link|list|ls|outdated|update|upgrade|why|info|view|exec|dlx|audit|ci|config|set|deploy|prune|dedupe|patch|workspace|workspaces|login|logout|whoami|search|version|help|cache'),
      commandWithSubs('git', 'status|commit|push|pull|add|diff|log|checkout|branch|merge|rebase|clone|fetch|reset|restore|stash|tag|remote|init|config|show|blame|cherry-pick|switch|worktree|submodule|clean|grep|mv|rm|reflog|rev-parse|shortlog|describe|ls-files|show-ref|bisect'),
      commandWithSubs('gh', 'auth|repo|pr|issue|release|workflow|run|api|gist|org|project|secret|variable|search|status|browse|clone|config|extension|label|alias'),
      commandWithSubs('brew', 'install|uninstall|update|upgrade|list|ls|search|info|doctor|config|services|tap|cleanup|deps|fetch|link|unlink|outdated|pin|unpin|reinstall|switch|uses|leaves'),
      commandWithSubs('docker', 'run|build|ps|images|exec|compose|pull|push|login|logout|stop|start|rm|rmi|network|volume|container|system|inspect|tag|save|load|version|info|stats|logs|cp|commit|create|events|export|history|import|kill|pause|unpause|port|rename|restart|top|wait'),
      commandWithSubs('kubectl', 'get|apply|describe|delete|logs|exec|create|edit|port-forward|rollout|scale|set|expose|run|explain|version|config|cluster-info|top|cp|cordon|drain|uncordon|taint|label|annotate|patch|replace|auth|api-resources|api-versions|diff|events|wait'),
      commandWithSubs('cargo', 'build|run|test|check|clean|doc|new|init|add|remove|update|publish|install|uninstall|search|login|package|fmt|clippy|bench|tree|metadata|vendor'),
      commandWithSubs('deno', 'run|test|bench|fmt|lint|check|info|install|uninstall|upgrade|init|repl|eval|bundle|compile|doc|task|cache|coverage|types'),
      commandWithSubs('pip3?', 'install|uninstall|download|freeze|list|show|check|search|wheel|hash|completion|debug|help|index|inspect|config|cache'),
      commandWithSubs('python3?', '-[A-Za-z-]+|[A-Za-z0-9_./-]+\\.py'),
      commandWithSubs('curl', '-[A-Za-z-]+|https?://\\S+|[A-Za-z0-9-]+\\.[A-Za-z]{2,}'),
      commandWithSubs('wget', '-[A-Za-z-]+|https?://\\S+|[A-Za-z0-9-]+\\.[A-Za-z]{2,}'),
      commandWithSubs('pkill|osascript|afplay', '-[A-Za-z-]+|[A-Za-z0-9_./-]+'),
    ].join('|') +
    ')' +
    COMMAND_TAIL,
  'g',
)

const bareExtension = 'tsx?|jsx?|mjs|cjs|json|mdx?|py|rb|go|rs|java|kt|swift|c|h|cpp|hpp|cs|php|sh|zsh|bash|ya?ml|toml|css|scss|html?|xml|sql|txt|lock'
const PATH_LINE = /(?<![\w./:-])(?:[A-Za-z]:)?(?:(?:~|\.{1,2})?\/)?(?:[\w.@+-]+\/)+[\w.@+-]+\.[A-Za-z][A-Za-z0-9]{0,9}:(\d+)(?:[-–](\d+))?(?::\d+)?(?![\w/])/g
const PATH_EXT = /(?<![\w./:-])(?:(?:~|\.{1,2})?\/)?(?:[\w.@+-]+\/)+[\w.@+-]+\.[A-Za-z][A-Za-z0-9]{0,9}(?![\w/])/g
const PATH_ABS = /(?<![\w./:-])\/(?:[\w.@+-]+\/)+[\w.@+-]+(?![\w/])/g
const BARE_FILE = new RegExp(`(?<![\\w./@-])(?:[\\w-]+\\.)+(?:${bareExtension})(?![\\w/])`, 'g')
const LONG_ID = /\b(?=[0-9a-f-]*[a-f])[0-9a-f]{4,}(?:-[0-9a-f]{4,})+(?:-?(?:\.{3}|…))?(?![0-9a-f])/gi
const COMMIT_CODE = /\b(?=[0-9a-f]{7,40}\b)(?=[0-9a-f]*[0-9])(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/gi

const stripExt = (name: string) => name.replace(/\.[A-Za-z][A-Za-z0-9]{0,9}$/, '').replace(/\./g, ' ')

const sayLine = (line: string) =>
  line
    .replace(/^\s*(?:>\s*)+/, '')
    .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+(?:\[[ xX]\]\s+)?)/, '')
    .replace(/^\s*\||\|\s*$/g, '')
    .replace(/\s*\|\s*/g, ', ')
    .replace(/`([^`]*)`/g, (_: string, inner: string) => (isShellCommand(inner) ? 'a command' : inner))
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S*[^\s.,;:!?)\]]/g, 'link')
    .replace(PLAIN_COMMAND, 'a command')
    .replace(PATH_LINE, (match: string, line: string, endLine: string | undefined) => {
      const file = match.replace(/:\d+(?:[-–]\d+)?(?::\d+)?$/, '').split('/').pop() ?? ''
      const name = stripExt(file)
      return endLine ? `${name}, lines ${line} to ${endLine}` : `${name}, line ${line}`
    })
    .replace(PATH_EXT, (match: string) => stripExt(match.split('/').pop() ?? match))
    .replace(PATH_ABS, (match: string) => match.split('/').pop() || match)
    .replace(LONG_ID, 'an id')
    .replace(COMMIT_CODE, 'a commit')
    .replace(BARE_FILE, (match: string) => stripExt(match))
    .replace(/\s*(?:->|=>|→)\s*/g, ' to ')
    .replace(/\s+>\s+/g, ', ')
    .replace(/~(?=[$€£]?\d)/g, 'about ')
    .replace(/\s*—\s*|\s+(?:–|--?)\s+/g, ', ')
    .replace(/[*~`]+/g, '')
    .replace(/_+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

function toSpeech(text: string): string {
  const lines = text.replace(/```[\s\S]*?```/g, ' code omitted. ').split('\n')
  return lines
    .map((line, i) => {
      if (RULE_LINE.test(line)) return ''
      const said = sayLine(line)
      // A line that only wraps on to the next one is left open; anything that ends a thought is closed.
      const after = lines[i + 1]
      const isEnd = ITEM_LINE.test(line) || after === undefined || after.trim() === '' || ITEM_LINE.test(after)
      return said !== '' && isEnd && !/[.!?:;,]["'”’)\]]*$/.test(said) ? said + '.' : said
    })
    .filter(Boolean)
    .join(' ')
}

const DOTS = 62
const SPACING = 14
const WIDTH = DOTS * SPACING

type Loudness = { seconds: number; amps: number[] }

// Pulse dots. Each dot is one slice of the section's speech: it swells as its slice is spoken,
// by how loud that slice is, then settles, so the row draws the voice as it goes.
const waveSvg = (isOn: boolean, loud: Loudness | null) => {
  const dots = Array.from({ length: DOTS }, (_, i) => {
    const cx = SPACING / 2 + i * SPACING
    const base = '<circle cx="' + cx + '" cy="9.5" r="2" fill="#7c8cf8"'
    if (!isOn || !loud) return base + ' fill-opacity="0.4"/>'
    const bob = (8.2 - 0.9 * ((i % 4) / 3)).toFixed(1)
    const amp = loud.amps[i] ?? 0
    const start = i / DOTS
    const mid = start + 0.5 / DOTS
    const end = Math.min(start + 1 / DOTS, 0.9999)
    const peak = (2 + amp * 5.5).toFixed(2)
    const keep = (2 + amp * 3).toFixed(2)
    return (
      base + '><animate attributeName="cy" values="9.5;' + bob + ';9.5;' + (19 - Number(bob)).toFixed(1) + ';9.5" dur="1.2s" begin="' +
      ((i % 12) * 0.1).toFixed(1) + 's" repeatCount="indefinite"/><animate attributeName="r" values="2;2;' + peak + ';' + keep + ';' + keep +
      '" keyTimes="0;' + start.toFixed(4) + ';' + mid.toFixed(4) + ';' + end.toFixed(4) + ';1" dur="' +
      loud.seconds.toFixed(2) + 's" begin="0s" fill="freeze"/></circle>'
    )
  })
  return '<svg xmlns="http://www.w3.org/2000/svg" width="' + WIDTH + '" height="19" viewBox="0 0 ' + WIDTH + ' 19">' + dots.join('') + '</svg>'
}

const MEASURE = [
  'import wave,struct,sys',
  'w=wave.open(sys.argv[1]);n=w.getnframes();r=w.getframerate()',
  's=struct.unpack("<%dh"%n,w.readframes(n));k=int(r*0.05)',
  'e=[(sum(x*x for x in s[i:i+k])/k)**.5 for i in range(0,max(n-k,1),k)] or [0]',
  'N=int(sys.argv[2]);m=max(e) or 1;per=len(e)/N',
  'a=[max(e[int(i*per):max(int((i+1)*per),int(i*per)+1)] or [0])/m for i in range(N)]',
  'print(round(n/r,2),",".join(str(round(x**0.5,2)) for x in a))',
].join('\n')

// Splits a reply into sections at blank lines; short pieces join the one after them.
// An ask announcement keeps each part as its own section, so the player can skip by part.
function splitSections(text: string, keepPieces = false): string[] {
  const parts = text
    .replace(/```[\s\S]*?```/g, ' code omitted. ')
    .split(/\n\s*\n/)
    .map(toSpeech)
    .filter(Boolean)
  if (keepPieces) return parts
  const out: string[] = []
  let carry = ''
  for (const part of parts) {
    const joined = carry ? carry + ' ' + part : part
    if (joined.length < 80) carry = joined
    else {
      out.push(joined)
      carry = ''
    }
  }
  if (carry) {
    if (out.length > 0) out[out.length - 1] += ' ' + carry
    else out.push(carry)
  }
  return out
}

// Used when the sound cannot be measured: the dots still follow the words, estimated from their syllables.
function estimate(text: string): Loudness {
  const units: number[] = []
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const syllables = Math.max(1, (word.toLowerCase().match(/[aeiouy]+/g) ?? []).length)
    for (let k = 0; k < syllables; k += 1) units.push(k === 0 ? 1 : 0.65)
    if (/[.,;:!?]$/.test(word)) units.push(0, 0)
  }
  const amps = Array.from({ length: DOTS }, (_, i) => {
    const at = Math.min(units.length - 1, Math.floor((i / DOTS) * units.length))
    const unit = units[at] ?? 0
    return unit === 0 ? 0.05 : Math.min(1, unit * (0.7 + 0.3 * Math.abs(Math.sin(at * 1.7))))
  })
  return { seconds: Math.max(1, units.length * 0.21), amps }
}

// ---- The player ----
//
// One reader at a time reads sections aloud from the cursor onward. Every button and every new
// prompt bumps `gen`, which tells the running reader to stop, and kills the voice that is playing.
// Speech runs as our own `say` process, so stopping it is certain and nothing queues up behind it.

type Turn = { sections: string[]; isLive: boolean }

let defaultVoice = 'System default'
let loudness: Loudness | null = null
const turns: Turn[] = []
let live = -1 // the turn the model is working on now, or -1
let cursor = { turn: -1, section: 0 } // the section being read, or the next one to read
let gen = 0
let reader: Promise<void> | null = null
let resume = { turn: -1, section: 0, word: 0 } // where a section stopped for a volume change goes on from
let readerGen = -1
let canRunSay = true // false when the host refuses `say` from the start; $.audio.speak is used instead
let hasSaid = false // `say` has run here at least once, so a later failure is a one-off, not a refusal
let lastFailure = ''
// Set by the reader while a section plays; a volume change calls it. The slider's messages come from
// code, not from the person, so they never run commands themselves: the reader, started by the
// person, stops the voice and reads the section again at the new volume.
let onVolumeChange: (() => void) | null = null
let lastVolumeChange = 0 // when the volume last changed, so the pause after one waits out the next
const RESUME_PAUSE_MS = 2000 // after a volume change, the voice waits this long, then resumes
const RESUME_SENTENCE_WORDS = 30 // and reads the sentence again from its start, unless that is further back than this
const RESUME_BACK_WORDS = 5 // then it goes back this many words instead,
const RESUME_SNAP_WORDS = 5 // and up to this many more, to start just after a comma
const SAY_START_SECONDS = 0.5 // about how long `say` takes before the first word is heard
const heard = new Set<string>() // messages of this turn already added, so the last one is not added twice
let chatTitleFromClassic = '' // `session_title` from the classic SessionStart hook, when it has one
let turnTexts: string[] = [] // the model's messages this turn, for the short version in an ask
let turnSeenTexts = new Set<string>()
let turnAskSpoken = false // this turn's ask has been said (or queued to be said), once

function lastSpoken(): number {
  for (let t = turns.length - 1; t >= 0; t -= 1) if ((turns[t]?.sections.length ?? 0) > 0) return t
  return -1
}

async function showState($: EngineInterface) {
  const sections = turns[cursor.turn]?.sections ?? []
  const shown = Math.min(cursor.section, sections.length - 1)
  await update($, marker, () => (sections.length > 0 ? `${shown + 1}/${sections.length}` : ''))
  await update($, isActive, () => reader !== null || turns[cursor.turn]?.isLive === true)
}

async function currentVoice($: EngineInterface): Promise<string | undefined> {
  const chosen = (await read($, voiceChoice)) ?? defaultVoice
  return chosen === 'System default' ? undefined : chosen
}

// Renders the section to a temporary sound file to measure how loud each moment is, for the wave.
// It takes a second or two, so it runs ahead, at low priority, while the section before is being spoken.
async function measure($: EngineInterface, text: string, voice: string | undefined): Promise<Loudness | null> {
  if (!canRunSay) return null
  fileCount += 1
  const id = String(await $.clock.now()) + '-' + fileCount
  const wav = '/tmp/auto-voice-' + id + '.wav'
  try {
    const toFile = ['-o', wav, '--file-format=WAVE', '--data-format=LEI16@8000', '-f', '-']
    const render = voice ? ['say', '-v', voice, ...toFile] : ['say', ...toFile]
    await $.process.run(['taskpolicy', '-c', 'background', ...render], { stdin: text, timeoutMs: 20000 })
    const out = await $.process.run(['python3', '-c', MEASURE, wav, String(DOTS)])
    const [seconds, list] = out.stdout.trim().split(' ')
    const amps = (list ?? '').split(',').map(Number)
    return amps.length === DOTS && Number(seconds) > 0 ? { seconds: Number(seconds), amps } : null
  } catch {
    return null
  } finally {
    await $.process.run(['rm', '-f', wav]).catch(() => {})
  }
}

let fileCount = 0
const measured = new Map<string, Loudness>()
const measuring = new Set<string>()

async function prepare($: EngineInterface, text: string | undefined, voice: string | undefined) {
  if (!text) return
  const key = (voice ?? '') + '|' + text
  if (measured.has(key) || measuring.has(key)) return
  measuring.add(key)
  const loud = await measure($, text, voice)
  measuring.delete(key)
  if (loud) measured.set(key, loud)
}

// ---- Volume ----
//
// Most Mac voices take a volume inside the text (`[[volm 0.5]]`). Siri voices ignore it, so for
// those the section is rendered to a sound file and played with `afplay` at the volume instead.
// Which kind a voice is gets found out once, by rendering a few words at two volumes.

const PROBE = 'import wave,struct,sys\nw=wave.open(sys.argv[1]);n=w.getnframes();s=struct.unpack("<%dh"%n,w.readframes(n))\nprint(int((sum(x*x for x in s)/max(n,1))**.5))'
const takesVolm = new Map<string, boolean>()
let playTag = 'x' // names this session's playback files, so stopping never touches another session's

async function loudnessOf($: EngineInterface, text: string, voice: string | undefined): Promise<number> {
  fileCount += 1
  const wav = '/tmp/auto-voice-probe-' + playTag + '-' + fileCount + '.wav'
  try {
    const toFile = ['-o', wav, '--file-format=WAVE', '--data-format=LEI16@8000', '-f', '-']
    await $.process.run(voice ? ['say', '-v', voice, ...toFile] : ['say', ...toFile], { stdin: text, timeoutMs: 20000 })
    const out = await $.process.run(['python3', '-c', PROBE, wav])
    return Number(out.stdout.trim())
  } finally {
    await $.process.run(['rm', '-f', wav]).catch(() => {})
  }
}

async function voiceTakesVolm($: EngineInterface, voice: string | undefined): Promise<boolean> {
  const known = takesVolm.get(voice ?? '')
  if (known !== undefined) return known
  try {
    const full = await loudnessOf($, 'Testing the volume, one two three.', voice)
    const low = await loudnessOf($, '[[volm 0.2]] Testing the volume, one two three.', voice)
    if (!(full > 0) || !(low >= 0)) return true // could not tell: the volume inside the text is the safe guess
    const answer = low < full * 0.6
    takesVolm.set(voice ?? '', answer)
    return answer
  } catch {
    return true
  }
}

const DOT_LEVELS = [20, 40, 60, 80, 100] // what each volume dot sets, in percent (no-slider surfaces)

const speakerIcon = (muted: boolean, level: number) =>
  muted ? '🔇' : level < 0.34 ? '🔈' : level < 0.67 ? '🔉' : '🔊'

// Speaks one section and resolves when it has ended or been stopped.
// The voice runs under a name of its own (argv[0]), so stopping this chat never stops another chat's voice.
function sayCommand(args: string[]): string[] {
  return ['/bin/bash', '-c', 'exec -a "$0" /usr/bin/say "$@"', 'auto-voice-say-' + playTag, ...args]
}

async function speak($: EngineInterface, text: string, voice: string | undefined, isCurrent: () => boolean) {
  if (canRunSay) {
    try {
      const level = await read($, volume)
      const named = voice ? ['-v', voice] : []
      if (level >= 0.995) {
        await $.process.run(sayCommand([...named, '-f', '-']), { stdin: text, timeoutMs: 600000 })
        hasSaid = true
        return
      }
      if (await voiceTakesVolm($, voice)) {
        if (!isCurrent()) return
        await $.process.run(sayCommand([...named, '-f', '-']), { stdin: `[[volm ${level.toFixed(2)}]] ${text}`, timeoutMs: 600000 })
        hasSaid = true
        return
      }
      fileCount += 1
      const file = '/tmp/auto-voice-play-' + playTag + '-' + fileCount + '.aiff'
      try {
        await $.process.run(['say', ...named, '-o', file, '-f', '-'], { stdin: text, timeoutMs: 120000 })
        if (!isCurrent()) return
        await $.process.run(['afplay', '-v', level.toFixed(2), file], { timeoutMs: 600000 })
        hasSaid = true
      } finally {
        await $.process.run(['rm', '-f', file]).catch(() => {})
      }
      return
    } catch (err) {
      // Refused from the start: the host does not let the mod run `say`, so the engine speaks instead.
      // After `say` has worked, a failure is a one-off: say why once, and try `say` again next time.
      if (!hasSaid) canRunSay = false
      else {
        const why = String(err).slice(0, 100)
        if (why !== lastFailure) $.ui.toast(`auto-voice: the voice failed (${why})`)
        lastFailure = why
        return
      }
    }
  }
  await $.audio.speak(text, { voice }).catch(() => {})
}

async function silence($: EngineInterface) {
  if (!canRunSay && !hasSaid) return
  await $.process.run(['pkill', '-f', 'auto-voice-say-' + playTag + '( |$)']).catch(() => {})
  await $.process.run(['pkill', '-f', '/tmp/auto-voice-play-' + playTag + '-']).catch(() => {})
}

// Stops the voice for good: a reader that started its `say` just after the first stop is stopped again.
async function stopReading($: EngineInterface) {
  gen += 1
  await silence($)
  if (reader && readerGen !== gen) {
    await Promise.race([reader, $.clock.sleep(300)])
    if ((reader as Promise<void> | null) !== null && readerGen !== gen) await silence($)
  }
}

// Paused (this reply) or muted (the whole session): either way, nothing is read.
async function isQuiet($: EngineInterface): Promise<boolean> {
  return (await read($, isPaused)) || (await read($, isMuted))
}

// The start of the sentence the voice was stopped in, so it is heard again whole. In a very long
// sentence, a few words back instead, moved to just after a comma when one is close.
function resumePoint(words: string[], reached: number): number {
  // The estimate can run a word or two ahead, into the next sentence: count from a little before it.
  const at = Math.max(0, Math.min(reached, words.length) - 2)
  for (let i = at; i >= 0 && at - i <= RESUME_SENTENCE_WORDS; i -= 1) {
    if (i === 0 || /[.!?]["')\]]*$/.test(words[i - 1] ?? '')) return i
  }
  const back = Math.max(0, reached - RESUME_BACK_WORDS)
  for (let i = Math.min(back + 1, reached); i > Math.max(0, back - RESUME_SNAP_WORDS); i -= 1) {
    if (/[.,;:!?]$/.test(words[i - 1] ?? '')) return i
  }
  return back
}

async function readLoop($: EngineInterface, myGen: number) {
  try {
    await showState($)
    for (;;) {
      if (myGen !== gen || (await isQuiet($))) return
      const sections = turns[cursor.turn]?.sections ?? []
      if (cursor.section >= sections.length) return
      const full = sections[cursor.section] ?? ''
      const words = full.split(/\s+/).filter(Boolean)
      if (resume.turn !== cursor.turn || resume.section !== cursor.section) resume = { ...cursor, word: 0 }
      const from = Math.min(resume.word, Math.max(0, words.length - 1))
      const text = from > 0 ? words.slice(from).join(' ') : full
      await showState($)
      const voice = await currentVoice($)
      // How long the whole section takes: measured where it could be, else estimated from its words.
      const whole = measured.get((voice ?? '') + '|' + full) ?? estimate(full)
      const seconds = (whole.seconds * (words.length - from)) / Math.max(1, words.length)
      loudness = from > 0 ? { seconds, amps: estimate(text).amps } : whole
      // Measure the next section a moment after this one starts: rendering sound while the voice
      // is starting makes it stutter, and two seconds in it no longer does (tested on every voice).
      const upcoming = sections[cursor.section + 1]
      const here = cursor
      $.clock.after(2000, () => {
        if (myGen === gen && cursor === here) void prepare($, upcoming, voice)
      })
      await update($, isSpeaking, () => true)
      if (myGen !== gen || (await isQuiet($))) return
      let isChanged = false
      const changed = new Promise<void>(done => {
        onVolumeChange = () => {
          isChanged = true
          done()
        }
      })
      const startedAt = await $.clock.now()
      const speaking = speak($, text, voice, () => myGen === gen && !isChanged)
      await Promise.race([speaking, changed])
      if (isChanged) {
        // Where it had got to, from how long it had spoken out of how long this part takes.
        const spoken = Math.max(0, ((await $.clock.now()) - startedAt) / 1000 - SAY_START_SECONDS)
        const reached = Math.floor(Math.min(1, spoken / Math.max(0.5, seconds)) * (words.length - from))
        await silence($)
        resume = { ...cursor, word: resumePoint(words, from + reached) }
      }
      await speaking
      onVolumeChange = null
      await update($, isSpeaking, () => false)
      if (myGen !== gen) return
      if (isChanged) {
        // Wait until the volume has been left alone for a moment, then go on from a few words back.
        for (;;) {
          const wait = lastVolumeChange + RESUME_PAUSE_MS - (await $.clock.now())
          if (wait <= 0) break
          await $.clock.sleep(wait)
          if (myGen !== gen) return
        }
        continue
      }
      cursor = { turn: cursor.turn, section: cursor.section + 1 }
    }
  } finally {
    onVolumeChange = null
    await update($, isSpeaking, () => false)
  }
}

// Reads from the cursor while `myGen` is current; waits out an older reader first.
async function pump($: EngineInterface, myGen: number) {
  while (reader) {
    if (myGen !== gen) return
    if (readerGen === gen) await reader
    else {
      // An older reader is still finishing: give it a moment, and silence it again if it is still talking.
      await Promise.race([reader, $.clock.sleep(400)])
      if (readerGen !== gen && (reader as Promise<void> | null) !== null) await silence($)
    }
  }
  if (myGen !== gen) return
  readerGen = myGen
  const mine = readLoop($, myGen)
  reader = mine
  try {
    await mine
  } finally {
    if (reader === mine) reader = null
    await showState($)
  }
}

// Stops whatever is being read and makes the cursor's section the next thing read.
async function jumpTo($: EngineInterface, turn: number, section: number) {
  gen += 1
  cursor = { turn, section }
  resume = { turn: -1, section: 0, word: 0 } // a jump reads the section from its start
  await update($, isPaused, () => false)
  await setMuted($, false) // pressing play, previous or next means: read this
  await silence($)
  await showState($)
  const myGen = gen
  $.clock.after(0, () => {
    void pump($, myGen)
  })
}

async function pressPrevious($: EngineInterface) {
  const sections = turns[cursor.turn]?.sections ?? []
  const shown = Math.min(cursor.section, sections.length - 1)
  if (shown > 0) return jumpTo($, cursor.turn, shown - 1)
  for (let t = cursor.turn - 1; t >= 0; t -= 1) if ((turns[t]?.sections.length ?? 0) > 0) return jumpTo($, t, 0)
  if (sections.length > 0) return jumpTo($, cursor.turn, 0)
}

async function pressNext($: EngineInterface) {
  const sections = turns[cursor.turn]?.sections ?? []
  const shown = Math.min(cursor.section, sections.length - 1)
  if (shown < sections.length - 1) return jumpTo($, cursor.turn, shown + 1)
  for (let t = cursor.turn + 1; t < turns.length; t += 1) if ((turns[t]?.sections.length ?? 0) > 0) return jumpTo($, t, 0)
  // The newest section of the newest turn: skip the rest of it.
  cursor = { turn: cursor.turn, section: sections.length }
  await stopReading($)
  await showState($)
}

async function pressPlayPause($: EngineInterface) {
  const quiet = await isQuiet($)
  const busy = reader !== null || turns[cursor.turn]?.isLive === true
  if (!quiet && busy) {
    await update($, isPaused, () => true)
    await stopReading($)
    await showState($)
    return
  }
  let turn = cursor.turn
  if ((turns[turn]?.sections.length ?? 0) === 0) turn = lastSpoken()
  const t = turns[turn]
  if (!t) return update($, isPaused, () => false)
  const isDone = !t.isLive && (turn !== cursor.turn || cursor.section >= t.sections.length)
  return jumpTo($, turn, isDone ? 0 : cursor.section)
}

// ---- Remembering which chats are muted ----
//
// Mute belongs to a chat, not to a window: the chat's id goes in a list in the plugin's store when it
// is muted and comes out when it is unmuted, and a chat that opens again (a resume, a restart, a
// switch back to it) is read from that list.
let chatId: string | null = null
let afterClear = false // the last session.end was a /clear: the chat goes on under a new id

async function mutedChats($: EngineInterface): Promise<string[]> {
  const saved = await $.store.get(MUTED_KEY).catch(() => undefined)
  return Array.isArray(saved) ? saved.filter((id): id is string => typeof id === 'string') : []
}

async function saveMuted($: EngineInterface, id: string, muted: boolean) {
  const rest = (await mutedChats($)).filter(other => other !== id)
  await $.store.set(MUTED_KEY, (muted ? [...rest, id] : rest).slice(-MUTED_MAX)).catch(() => {})
}

// Sets the mute of this chat and remembers it.
async function setMuted($: EngineInterface, muted: boolean) {
  await update($, isMuted, () => muted)
  if (chatId !== null) await saveMuted($, chatId, muted)
}

// Notices that the chat has changed (a start, a resume, a /clear) and takes up that chat's mute.
async function syncChat($: EngineInterface) {
  let id: string
  try {
    id = await $.session.id()
  } catch {
    return
  }
  if (id === chatId) return
  // A /clear starts a new chat in the same window: a muted window stays muted, and the new chat remembers it.
  const carry = afterClear && chatId !== null && (await read($, isMuted))
  chatId = id
  afterClear = false
  if (carry) await saveMuted($, id, true)
  else {
    const wasMuted = (await mutedChats($)).includes(id)
    await update($, isMuted, () => wasMuted)
  }
}

// The session mute: stops this session's voice for good, across replies, until pressed again
// (or until play, previous or next is pressed). Other sessions keep talking.
async function pressMute($: EngineInterface) {
  const now = !(await read($, isMuted))
  await setMuted($, now)
  if (now) await stopReading($)
  await showState($)
}

// From the slider (which stays open to adjust again) or the dots (which close once picked):
// sets the level and unmutes. The section being read starts again at the
// new volume, so the change is heard at once.
async function setVolume($: EngineInterface, percent: number, close = true) {
  const wasMuted = await read($, isMuted)
  const wasSpeaking = await read($, isSpeaking)
  const level = Math.max(0.05, Math.min(1, percent / 100))
  const before = await read($, volume)
  if (close) await update($, isVolumeOpen, () => false)
  await update($, volume, () => level)
  lastVolumeChange = await $.clock.now()
  await $.store.set(VOLUME_KEY, level).catch(() => {})
  if (wasMuted) {
    await setMuted($, false)
    await showState($)
    return
  }
  if (wasSpeaking && Math.abs(before - level) > 0.004) onVolumeChange?.()
}

async function loadVolume($: EngineInterface) {
  const saved = await $.store.get(VOLUME_KEY).catch(() => undefined)
  if (typeof saved === 'number' && saved > 0 && saved <= 1) await update($, volume, () => saved)
}

async function dismissTip($: EngineInterface) {
  await $.store.set(TIP_KEY, true)
  await update($, isTipShown, () => false)
}

async function openVoiceSettings($: EngineInterface) {
  await $.process.run(['open', VOICE_SETTINGS]).catch(() => {})
  await dismissTip($)
}

let lastStatus: string | undefined

function showStatus($: EngineInterface, text: string | undefined) {
  if (text === lastStatus) return
  lastStatus = text
  $.ui.status(text)
}

// From the settings panel: the voice picked is used from the next section on.
async function pickVoice($: EngineInterface, picked: string) {
  await update($, voiceChoice, () => picked)
}

// The Volume and settings buttons each open in the wave's place, so opening one closes the other.
async function toggleSettings($: EngineInterface) {
  await listVoices($)
  await update($, isVolumeOpen, () => false)
  await update($, isSettingsOpen, open => !open)
}

async function toggleVolume($: EngineInterface) {
  await update($, isSettingsOpen, () => false)
  await update($, isVolumeOpen, open => !open)
}

function openTurn(): number {
  turns.push({ sections: [], isLive: true })
  live = turns.length - 1
  return live
}

// A new message from the model: its sections join the live turn and are read if the cursor is there.
async function addSections($: EngineInterface, text: string, keepPieces = false): Promise<number> {
  if (live < 0) openTurn()
  heard.add(text)
  const sections = splitSections(text, keepPieces)
  if (sections.length === 0) return -1
  const target = live
  turns[target]?.sections.push(...sections)
  if (cursor.turn < 0) cursor = { turn: target, section: 0 }
  await showState($)
  return target
}

async function addMessage($: EngineInterface, text: string) {
  const target = await addSections($, text)
  if (target < 0) return
  if (cursor.turn === target && !(await isQuiet($))) await pump($, gen)
}

async function startTurn($: EngineInterface) {
  await listVoices($)
  const current = turns[live]
  if (current) current.isLive = false
  await stopReading($)
  const turn = openTurn()
  cursor = { turn, section: 0 }
  heard.clear()
  turnTexts = []
  turnSeenTexts = new Set()
  turnAskSpoken = false
  await update($, isPaused, () => false)
  await showState($)
}

async function endTurn($: EngineInterface, isAborted: boolean) {
  const current = turns[live]
  if (current) current.isLive = false
  live = -1
  if (isAborted) await stopReading($)
  await showState($)
}

// ---- Only read the ask ----
//
// With this on, nothing is read while Claude works. When the turn ends on a question, or Claude
// stops to ask one, this chat says its name, a short version of what was done, the question and its
// options. The ask is put into the same turns the player reads, so pause, skip and volume still work.

type AskQuestion = { text: string; options: string[] }
type AskParts = { summary: string; questions: AskQuestion[] }

const withStop = (text: string) => (/[.!?]["'”’)\]]*$/.test(text.trim()) ? text.trim() : text.trim() + '.')
const withQuestion = (text: string) => {
  const s = text.trim()
  if (!s) return ''
  if (/\?["'”’)\]]*$/.test(s)) return s
  if (/[.!]["'”’)\]]*$/.test(s)) return s.replace(/[.!](["'”’)\]]*)$/, '?$1')
  return s + '?'
}

// A local, one-or-two-sentence summary. No model or network: it takes the first sentences the
// voice would say anyway.
function shortSummary(text: string): string {
  const said = toSpeech(text).trim()
  if (!said) return ''
  const sentences = said.match(/[^.!?]+[.!?]+["'”’)\]]*|[^.!?]+$/g) ?? [said]
  return sentences
    .map(s => s.trim())
    .filter(Boolean)
    .slice(0, 2)
    .join(' ')
}

function buildAnnouncement(name: string, parts: AskParts): string {
  const out: string[] = [`The ${name} chat is asking.`]
  const summary = parts.summary.trim()
  if (summary) out.push(withStop(summary))
  parts.questions.forEach((q, qi) => {
    const question = q.text.trim()
    if (!question) return
    const prefix = parts.questions.length > 1 ? `Question ${numberWord(qi + 1)}:` : 'Question:'
    out.push(`${prefix} ${withQuestion(question)}`)
    q.options.slice(0, 4).forEach((opt, oi) => {
      const label = opt.trim()
      if (label) out.push(`Option ${numberWord(oi + 1)}: ${withStop(label)}`)
    })
  })
  return out.join('\n\n')
}

function parseAskTool(e: any): AskParts | null {
  const raw = Array.isArray(e?.questions) ? e.questions : Array.isArray(e?.input?.questions) ? e.input.questions : []
  const questions: AskQuestion[] = []
  for (const q of raw) {
    const text = typeof q?.question === 'string' ? q.question.trim() : ''
    if (!text) continue
    const options = (Array.isArray(q?.options) ? q.options : [])
      .map((o: any) => (typeof o?.label === 'string' ? o.label.trim() : ''))
      .filter(Boolean)
      .slice(0, 4)
    questions.push({ text, options })
  }
  return questions.length > 0 ? { summary: '', questions } : null
}

function parseWrapUp(e: any): AskParts | null {
  const ask = typeof e?.ask === 'string' ? e.ask.trim() : ''
  if (!ask) return null // no ask: no question, so say nothing
  const recap = typeof e?.recap === 'string' ? e.recap.trim() : ''
  const actions = Array.isArray(e?.actions) ? e.actions : []
  const options = actions
    .map((a: any) => {
      if (typeof a?.label === 'string' && a.label.trim()) return a.label.trim()
      const action = a?.action
      if (typeof action === 'string' && action.trim()) return action.trim().replace(/[_-]+/g, ' ')
      if (action && typeof action === 'object') {
        const named = action.kind ?? action.type ?? action.name
        if (typeof named === 'string' && named.trim()) return named.trim().replace(/[_-]+/g, ' ')
      }
      return ''
    })
    .filter(Boolean)
    .slice(0, 4)
  return { summary: shortSummary(recap), questions: [{ text: ask, options }] }
}

const PLAIN_LIST_LINE = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.+?)\s*$/

// A plain reply that ends in a question: the last paragraph or two, and any list of options after it.
function parsePlainAsk(text: string): AskParts | null {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  let i = lines.length - 1
  while (i >= 0 && lines[i]!.trim() === '') i -= 1
  const options: string[] = []
  while (i >= 0) {
    const line = lines[i] ?? ''
    if (line.trim() === '') {
      let j = i - 1
      while (j >= 0 && lines[j]!.trim() === '') j -= 1
      if (j >= 0 && PLAIN_LIST_LINE.test(lines[j] ?? '')) {
        i = j
        continue
      }
      break
    }
    const item = line.match(PLAIN_LIST_LINE)
    if (!item) break
    options.unshift(item[1]!.trim())
    i -= 1
  }
  const proseLines = lines.slice(0, i + 1)
  const prose = proseLines.join('\n').trim()
  if (!prose) return null
  const nonEmpty = proseLines.filter(l => l.trim() !== '')
  const lastLine = (nonEmpty.at(-1) ?? '').replace(/[*_`]+/g, '').trim()
  if (!/\?["'”’)\]]*$/.test(lastLine)) return null

  const blocks = prose
    .split(/\n\s*\n/)
    .map(b => b.trim())
    .filter(Boolean)
  const lastBlock = (blocks.at(-1) ?? '').replace(/[*_`]+/g, '')
  const sentences =
    lastBlock
      .match(/[^.!?]+[.!?]+["'”’)\]]*|[^.!?]+$/g)
      ?.map(s => s.trim())
      .filter(Boolean) ?? []
  let qStart = sentences.length
  while (qStart > 0 && /\?["'”’)\]]*$/.test(sentences[qStart - 1] ?? '')) qStart -= 1
  const qSentences = sentences.slice(qStart)
  const question = (qSentences.length ? qSentences.join(' ') : lastBlock).trim()
  const beforeInBlock = sentences.slice(0, qStart).join(' ').trim()
  const tailBefore = (blocks.slice(-2, -1).join(' ').trim()).replace(/[*_`]+/g, '')
  const summarySource = [tailBefore, beforeInBlock].filter(Boolean).join(' ').trim()
  const summary = shortSummary(summarySource)
  return { summary, questions: [{ text: question, options: options.slice(0, 4) }] }
}

function noteTurnText(text: string) {
  if (!text || turnSeenTexts.has(text)) return
  turnSeenTexts.add(text)
  turnTexts.push(text)
}

async function latestCustomTitle($: EngineInterface): Promise<string> {
  try {
    const info = await $.session.info()
    const path = info?.transcriptPath
    if (!path) return ''
    const raw = await $.fs.read(path)
    if (typeof raw !== 'string') return ''
    let found = ''
    for (const line of raw.split('\n')) {
      if (!line.includes('custom-title')) continue
      try {
        const row = JSON.parse(line)
        if (row?.type === 'custom-title' && typeof row.customTitle === 'string' && row.customTitle.trim()) {
          found = row.customTitle.trim()
        }
      } catch {}
    }
    return found
  } catch {
    return ''
  }
}

const folderName = (path: string) => path.replace(/\/+$/, '').split('/').pop() ?? ''

async function resolveChatName($: EngineInterface): Promise<string> {
  const titled = await latestCustomTitle($)
  if (titled) return titled
  if (chatTitleFromClassic.trim()) return chatTitleFromClassic.trim()
  try {
    const cwd = await $.session.cwd()
    const name = folderName(cwd)
    if (name) return name
  } catch {}
  try {
    const root = await $.session.root()
    const name = folderName(root)
    if (name) return name
  } catch {}
  return 'this'
}

// Two chats asking at once take turns: a lock directory in /tmp is made with mkdir (atomic), held
// while this chat says its ask, and removed in a finally. A lock left by a crash is cleared when old.
const ASK_LOCK = '/tmp/auto-voice-ask.lock'
const ASK_LOCK_STALE_MS = 120000
const ASK_LOCK_WAIT_MS = 180000

async function acquireAskLock($: EngineInterface, valid: () => Promise<boolean>): Promise<{ ok: boolean; release: () => Promise<void> }> {
  const started = await $.clock.now()
  const none = async () => {}
  for (;;) {
    if (!(await valid())) return { ok: false, release: none }
    let made = false
    try {
      const out = await $.process.run(['mkdir', ASK_LOCK], { timeoutMs: 5000 })
      made = out.exitCode === 0
    } catch {
      return { ok: true, release: none } // the lock cannot be used here: speak rather than stay silent
    }
    if (made) {
      return {
        ok: true,
        release: async () => {
          await $.process.run(['rmdir', ASK_LOCK], { timeoutMs: 5000 }).catch(() => {})
        },
      }
    }
    try {
      const stat: any = await ($.fs as any).stat(ASK_LOCK)
      if (stat && typeof stat.mtimeMs === 'number' && (await $.clock.now()) - stat.mtimeMs > ASK_LOCK_STALE_MS) {
        await $.process.run(['rmdir', ASK_LOCK], { timeoutMs: 5000 }).catch(() => {})
        continue
      }
    } catch {}
    if ((await $.clock.now()) - started > ASK_LOCK_WAIT_MS) return { ok: true, release: none }
    await $.clock.sleep(120)
  }
}

async function playAskSpeech($: EngineInterface, targetTurn: number, jobGen: number) {
  const valid = async () =>
    gen === jobGen && !(await isQuiet($)) && !(await isOffHere($))
  if (!(await valid())) return
  const lock = await acquireAskLock($, valid)
  if (!lock.ok) return
  try {
    if (!(await valid()) || gen !== jobGen) return
    if (cursor.turn !== targetTurn) {
      cursor = { turn: targetTurn, section: 0 }
    }
    await pump($, gen)
  } finally {
    await lock.release()
  }
}

async function announceAsk($: EngineInterface, parts: AskParts): Promise<void> {
  if (!(await read($, isAskOnly))) return
  if (await isOffHere($)) return
  if (turnAskSpoken) return
  turnAskSpoken = true
  const jobGen = gen
  const name = await resolveChatName($)
  const announcement = buildAnnouncement(name, parts)
  if (!announcement.trim() || gen !== jobGen) return
  const target = await addSections($, announcement, true)
  if (target < 0) return
  if (await isQuiet($)) return // muted (or paused): stays silent; play can still read it later
  void playAskSpeech($, target, jobGen).catch(err => {
    $.ui.toast(`auto-voice: ${String(err).slice(0, 80)}`)
  })
}

async function toggleAskOnly($: EngineInterface) {
  const next = !(await read($, isAskOnly))
  await update($, isAskOnly, () => next)
  await $.store.set(ONLY_ASK_KEY, next).catch(() => {})
  if (next) await stopReading($)
}

async function loadAskOnly($: EngineInterface) {
  const saved = await $.store.get(ONLY_ASK_KEY).catch(() => undefined)
  await update($, isAskOnly, () => saved !== false) // on unless turned off
}

// ---- Cloud sessions ----
//
// In a cloud session, including a scheduled task that runs in one, the machine's `say` is not the
// person's speaker, so the mod stays completely off there: no voice, no bar, nothing started.
// Decided once per session, the first time it is needed.
let isOff: boolean | null = null

async function isOffHere($: EngineInterface): Promise<boolean> {
  if (isOff !== null) return isOff
  let off = false
  try {
    if ((await $.session.info()).isHosted === true) off = true
  } catch {}
  try {
    const remote = await $.env.get('CLAUDE_CODE_REMOTE')
    if (remote !== undefined && remote !== '' && remote !== '0' && remote.toLowerCase() !== 'false') off = true
  } catch {}
  isOff = off
  return off
}

export const register: Register = (on, options) => {
  defaultVoice = typeof options.voice === 'string' ? options.voice : 'System default'

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    isOff = null
    if (await isOffHere($)) return started
    await syncChat($)
    playTag = String(await $.clock.now()) + '-' + Math.floor(Math.random() * 1e6)
    await loadVolume($)
    await loadAskOnly($)
    await listVoices($)
    return started
  })

  // The classic hook carries the session's title when the session starts with one.
  on('classic.SessionStart', async ($, e, next) => {
    chatTitleFromClassic = typeof (e as any).session_title === 'string' ? (e as any).session_title.trim() : ''
    return next(e)
  })


  on('session.end', async ($, e, next) => {
    afterClear = e.reason === 'clear'
    return next(e)
  })

  // The slider reports a level when the mouse button comes up, or an arrow key is pressed.
  on('ui.message', async ($, e, next) => {
    if (e.element !== 'volume-slider' || (await isOffHere($))) return next(e)
    const data = e.data as { level?: unknown } | null
    if (typeof data?.level !== 'number' || !Number.isFinite(data.level)) return {}
    await setVolume($, Math.max(5, Math.min(100, Math.round(data.level))), false)
    return { props: { level: Math.round((await read($, volume)) * 100) } }
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined && !(await isOffHere($))) {
      await syncChat($)
      await startTurn($)
    }
    return next(e)
  })

  // Each message the model writes, as soon as it is complete: read now, and the turn waits for it.
  // With only-ask on, keep the text for a summary and say nothing yet.
  on('turn.step', async function* ($, e, next) {
    const result = yield* next(e)
    if (e.agentId === undefined && result.answer && !(await isOffHere($))) {
      try {
        noteTurnText(result.answer)
        if (!(await read($, isAskOnly))) await addMessage($, result.answer)
      } catch (err) {
        $.ui.toast(`auto-voice: ${String(err).slice(0, 80)}`)
      }
    }
    return result
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId === undefined && !(await isOffHere($))) {
      if (e.reason === 'answer') {
        const askOnly = await read($, isAskOnly)
        const finalText = result.text || turnTexts[turnTexts.length - 1] || ''
        if (finalText) {
          if (askOnly) {
            noteTurnText(finalText)
            if (!e.isAborted) {
              const parts = parsePlainAsk(finalText)
              if (parts) {
                if (!parts.summary) {
                  parts.summary = shortSummary(turnTexts.filter(t => t !== finalText).join('\n\n'))
                }
                await announceAsk($, parts)
              }
            }
          } else if (result.text && !heard.has(result.text)) {
            await addMessage($, result.text)
          }
        }
      }
      await endTurn($, e.isAborted)
    }
    return result
  })

  // The two tool asks. An AskUserQuestion waits for the answer, so speak when the call appears and
  // do not make the tool wait for the voice: `next(e)` runs alongside the announcement.
  on('tool.call', { tool: 'AskUserQuestion' }, ($, e, next) => {
    const pending = next(e)
    const ev = e as any
    if (ev.agentId === undefined) {
      const parts = parseAskTool(ev)
      if (parts) {
        parts.summary = shortSummary(turnTexts.join('\n\n'))
        void announceAsk($, parts).catch(err => {
          $.ui.toast(`auto-voice: ${String(err).slice(0, 80)}`)
        })
      }
    }
    return pending
  })

  on('tool.call', { tool: 'mcp__ccd_turn__wrap_up' }, ($, e, next) => {
    const pending = next(e)
    const ev = e as any
    if (ev.agentId === undefined) {
      const parts = parseWrapUp(ev)
      if (parts) {
        if (!parts.summary) parts.summary = shortSummary(turnTexts.join('\n\n'))
        void announceAsk($, parts).catch(err => {
          $.ui.toast(`auto-voice: ${String(err).slice(0, 80)}`)
        })
      }
    }
    return pending
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (await isOffHere($)) return next(e) // cloud or unattended session: no bar
    const paused = await read($, isPaused)
    const speaking = await read($, isSpeaking)
    const active = await read($, isActive)
    const voice = (await read($, voiceChoice)) ?? defaultVoice
    const position = await read($, marker)
    const muted = await read($, isMuted)
    const askOnly = await read($, isAskOnly)
    const tip = await read($, isTipShown)
    const level = await read($, volume)
    const icon = speakerIcon(muted, level)
    const volumeOpen = await read($, isVolumeOpen)
    const percentText = muted ? 'muted' : `${Math.round(level * 100)}%`
    const settingsOpen = await read($, isSettingsOpen)
    const voiceLabel = `Voice: ${voice === 'System default' ? 'Default' : shortName(voice)}`

    // A question from Claude holds the band, so the bar steps aside; a line under the prompt keeps
    // showing what the voice is doing until the question is answered.
    if (e.props.hasSurvey) {
      const state = muted ? 'muted' : paused ? 'paused' : speaking ? 'reading' : 'ready'
      showStatus($, `${icon} auto-voice · ${state}${position ? ' ' + position : ''} · ${voiceLabel}`)
      return next(e)
    }
    showStatus($, undefined)
    const table = $.ui.resolve(e)
    const { Box, Text, Button } = table
    const isOn = !paused && !muted && active
    const canSlide = e.surface === 'desktop' || e.surface === 'terminal' // the surfaces that draw a Client

    return (
      <Box width="100%" alignItems="center">
        <Button key="mute" label={icon} plain={true} onPress={() => pressMute($)} />
        <Text> </Text>
        <Button key="prev" label="⏮" onPress={() => pressPrevious($)} />
        <Text> </Text>
        <Button key="toggle" label={isOn ? '⏸' : '▶'} onPress={() => pressPlayPause($)} />
        <Text> </Text>
        <Button key="next" label="⏭" onPress={() => pressNext($)} />
        <Text dimColor> {position} </Text>
        <Box flexGrow={1} overflow="hidden">
          {/* While the Volume button is open, the volume slider takes the wave's place, end to end. */}
          {volumeOpen && canSlide && 'Client' in table ? (
            <table.Client key="volume-slider" module="./slider.tsx" width="100%" height={1} flexGrow={1} props={{ level: Math.round(level * 100) }} />
          ) : settingsOpen ? (
            // Settings: the voices to pick from, and a way to get more, in the wave's place.
            <Box width="100%" alignItems="center">
              <Text dimColor>Voice </Text>
              {voices.map((name, i) => (
                <Box key={`voice-row-${i}`} alignItems="center" flexShrink={0}>
                  <Button
                    key={`voice-${i}`}
                    label={(name === voice ? '✓ ' : '') + (name === 'System default' ? 'Default' : shortName(name))}
                    dimColor={name !== voice}
                    onPress={() => pickVoice($, name)}
                  />
                  <Text> </Text>
                </Box>
              ))}
              <Button
                key="only-ask"
                label={(askOnly ? '✓ ' : '') + 'Only read the ask'}
                dimColor={!askOnly}
                onPress={() => toggleAskOnly($)}
              />
              <Text> </Text>
              <Box flexGrow={1} />
              <Button key="tip-get" label="Get more voices" dimColor={!tip} onPress={() => openVoiceSettings($)} />
            </Box>
          ) : 'Svg' in table ? (
            <table.Svg source={waveSvg(speaking && !paused && !muted, loudness)} alt="Voice wave" width={WIDTH} height={19} isInteractive={true} />
          ) : (
            <Text dimColor>{speaking && !paused ? '●●●●●●●●' : '········'}</Text>
          )}
        </Box>
        <Text> </Text>
        {/* Volume: a button that opens the slider in the wave's place (five dots where a slider cannot be drawn). */}
        {volumeOpen && !canSlide ? (
          <Box flexDirection="row" alignItems="center" flexShrink={0}>
            {DOT_LEVELS.map((step, i) => (
              <Button
                key={`vol-${i + 1}`}
                label={!muted && Math.round(level * DOT_LEVELS.length) > i ? '●' : '○'}
                plain={true}
                onPress={() => setVolume($, step)}
              />
            ))}
            <Text> </Text>
          </Box>
        ) : null}
        <Button key="volume-open" label={`Volume: ${percentText}`} onPress={() => toggleVolume($)} />
        <Text> </Text>
        <Button key="settings" label="⚙️" dimColor={!settingsOpen && !tip} onPress={() => toggleSettings($)} />
      </Box>
    )
  })
}

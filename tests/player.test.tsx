import { expect, mock, test } from 'claude-code/testing'

// A section is ~80+ characters so each paragraph stays its own section.
const para = (name: string) => `${name} ` + 'and the voice keeps on reading these words aloud '.repeat(2)
const reply = (...names: string[]) => names.map(para).join('\n\n')

const SPEECH_MS = 1000
const ASK_LOCK = '/tmp/auto-voice-ask.lock'
const VOICE_LIST = [
  'Samantha            en_US    # Hello! My name is Samantha.',
  'Ava (Premium)       en_US    # Hello! My name is Ava.',
  'Aman (English (India)) en_IN    # Hi, I’m Siri!',
  'Zarvox              en_US    # Hello! My name is Zarvox.',
  'Evan (Enhanced)     en_US    # Hello! My name is Evan.',
  'Amélie (Premium)    fr_CA    # Bonjour, je m’appelle Amélie.',
  'Jamie (Premium)     en_GB    # Hello! My name is Jamie.',
  'Zoe (Premium)       en_US    # Hello! My name is Zoe.',
].join('\n')
const OK = { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false }
const BAR = {
  plugin: 'auto-voice',
  surface: 'desktop',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 4, bodyColumns: 120, scroll: { offset: 0, bodyRows: 4 }, view: {} },
} as const

// The world beneath the mod: a clock, and a `say` that "speaks" for SPEECH_MS unless pkill stops it.
function world(on: any, measureMs = 0, speechMs = SPEECH_MS, voiceList = VOICE_LIST, ignoresVolm: string[] = [], saved: Record<string, unknown> = {}, marked: string[] = []) {
  const files = new Map<string, { text: string; voice: string | undefined }>()
  const played: { text: string; voice: string | undefined; volume: string }[] = []
  const clock = mock.clock(on)
  // The plugin's store, in memory: `saved` is what it holds at the start; tests read it back from `store`.
  const store = new Map<string, unknown>(Object.entries(saved))
  on('store.get', (_: unknown, e: any) => ({ value: store.get(e.key) }))
  on('store.set', (_: unknown, e: any) => {
    store.set(e.key, JSON.parse(JSON.stringify(e.value)))
    return { value: undefined }
  })
  on('store.delete', (_: unknown, e: any) => {
    store.delete(e.key)
    return { value: undefined }
  })
  on('store.keys', () => ({ value: [...store.keys()] }))
  const opened: string[] = []
  const said: { text: string; voice: string | undefined }[] = []
  type Voice = { kind: string; match: string; owner: string; stop: () => void }
  let playing: Voice[] = []
  let most = 0
  const renders: { at: number; speechAt: number }[] = []
  const speechStarts: number[] = []
  const askLocks = new Set<string>()
  const pkills: string[][] = []
  let answer = ''
  let index = 0

  const addVoice = (kind: string, match: string, owner: string, autoStop = true) =>
    new Promise<void>(done => {
      let ended = false
      const voice: Voice = {
        kind,
        match,
        owner,
        stop: () => {
          if (ended) return
          ended = true
          playing = playing.filter(v => v !== voice)
          done()
        },
      }
      playing.push(voice)
      most = Math.max(most, playing.length)
      if (autoStop) void clock.sleep(speechMs).then(() => voice.stop())
    })

  on('process.run', async (_: unknown, e: any) => {
    let argv = e.argv as string[]
    let sayName: string | undefined
    // The mod speaks through bash `exec -a <own name> say ...`, so stopping it never stops another chat.
    if (argv[0] === '/bin/bash' && argv[1] === '-c' && typeof argv[2] === 'string' && argv[2].includes('exec -a')) {
      sayName = argv[3]
      argv = ['say', ...argv.slice(4)]
    }
    const [cmd, ...args] = argv
    if (cmd === 'osascript') return { value: { ...OK, stdout: JSON.stringify(marked) } }
    if (cmd === 'open') {
      opened.push(args[0] ?? '')
      return { value: OK }
    }
    if (cmd === 'pkill') {
      pkills.push(args)
      const [flag, pattern] = args
      let re: RegExp | null = null
      try {
        if (flag === '-f' && pattern) re = new RegExp(pattern)
      } catch {}
      for (const v of [...playing]) {
        const hit = flag === '-x' && pattern === 'say' ? v.kind === 'say' : re ? re.test(v.match) : false
        if (hit) v.stop()
      }
      return { value: OK }
    }
    if (cmd === 'mkdir' && args[0] === ASK_LOCK) {
      if (askLocks.has(ASK_LOCK)) return { value: { ...OK, exitCode: 1 } }
      askLocks.add(ASK_LOCK)
      return { value: OK }
    }
    if (cmd === 'rmdir' && args[0] === ASK_LOCK) {
      const had = askLocks.delete(ASK_LOCK)
      return { value: had ? OK : { ...OK, exitCode: 1 } }
    }
    if (cmd === 'say' && args[0] === '-v' && args[1] === '?') return { value: { ...OK, stdout: voiceList } }
    if (cmd === 'say' && !args.includes('-o')) {
      const v = args.indexOf('-v')
      said.push({ text: e.init?.stdin ?? '', voice: v >= 0 ? args[v + 1] : undefined })
      speechStarts.push(clock.now())
      await addVoice('say', sayName ?? 'say', sayName ? 'own' : 'foreign')
      return { value: OK }
    }
    // The volume probe: a few words rendered to a file, then measured. Voices named in `ignoresVolm`
    // come out just as loud with [[volm 0.2]] in front, as Siri voices do.
    if (cmd === 'say' && args.includes('-o')) {
      const v = args.indexOf('-v')
      files.set(args[args.indexOf('-o') + 1] ?? '', { text: e.init?.stdin ?? '', voice: v >= 0 ? args[v + 1] : undefined })
      return { value: OK }
    }
    if (cmd === 'python3' && args.length === 3) {
      const f = files.get(args[2] ?? '')
      const quiet = f?.text.startsWith('[[volm') && !ignoresVolm.includes(f.voice ?? '')
      return { value: { ...OK, stdout: quiet ? '200\n' : '1000\n' } }
    }
    if (cmd === 'afplay') {
      const f = files.get(args[2] ?? '')
      played.push({ text: f?.text ?? '', voice: f?.voice, volume: args[1] ?? '' })
      speechStarts.push(clock.now())
      await addVoice('afplay', args[2] ?? 'afplay', 'own')
      return { value: OK }
    }
    if (cmd === 'taskpolicy') renders.push({ at: clock.now(), speechAt: speechStarts.at(-1) ?? -1 })
    if (cmd === 'taskpolicy' && measureMs > 0) await clock.sleep(measureMs)
    return { value: { ...OK, exitCode: 1 } } // measuring the sound fails here: the word estimate is used
  })
  const statuses: (string | undefined)[] = []
  on('ui.toast', () => ({ value: undefined }))
  on('ui.status', (_: unknown, e: any) => {
    statuses.push(e.text)
    return { value: undefined }
  })
  on('turn.start', (_: unknown, e: any) => ({ turnId: e.turnId }))
  on('turn.complete', (_: unknown, e: any) => ({ text: e.answer }))
  on('tool.call', () => ({ result: '' }))
  on('session.start', (_: unknown, e: any) => ({ cwd: e.cwd }))
  on('classic.SessionStart', () => ({}))
  on('turn.step', async function* (_: unknown, e: any) {
    return { turnId: e.turnId, index: e.index, answer, toolUses: [], stopReason: 'end_turn', usage: null }
  })

  return {
    clock,
    store,
    said,
    played,
    pkills,
    texts: () => said.map(s => s.text.split(' ')[0]),
    isPlaying: () => playing.length > 0,
    ownPlaying: () => playing.some(v => v.owner === 'own'),
    otherPlaying: () => playing.some(v => v.owner === 'foreign'),
    addForeignVoice: (match: string) => addVoice('say', match, 'foreign', false),
    stopForeign: () => [...playing].filter(v => v.owner === 'foreign').forEach(v => v.stop()),
    holdAskLock: () => askLocks.add(ASK_LOCK),
    releaseAskLock: () => askLocks.delete(ASK_LOCK),
    lockHeld: () => askLocks.has(ASK_LOCK),
    most: () => most,
    statuses,
    opened,
    renders,
    // One model message; resolves when the turn may go on (after it was read, unless stopped).
    step: ($: any, text: string) => {
      answer = text
      const s = $.turn.step({ turnId: 't', index: index++, model: 'm', messageCount: 1 })
      let isDone = false
      const finished = (async () => {
        for await (const _ of s) void _
        await s.result
        isDone = true
      })()
      return { finished, isDone: () => isDone }
    },
  }
}

const label = async (ui: any, key: string) => (await ui.find({ key }))?.text
const name = async (ui: any, key: string) => (await ui.find({ key }))?.props.label
const markerText = async (ui: any) => (await ui.find({ type: 'Text', text: /^\s*\d+\/\d+\s*$/ }))?.text?.trim()

test('a live message is read section by section, and the turn waits for it', async ($, on) => {
  const w = world(on)
  const ui = await $.ui.mount(BAR)
  await $.turn.start({ text: 'hi', turnId: 't1' })

  const s = w.step($, reply('A1', 'A2', 'A3'))
  await w.clock.settle()
  expect(w.texts()).toEqual(['A1'])
  expect(await label(ui, 'toggle')).toBe('⏸')
  expect(await markerText(ui)).toBe('1/3')
  expect(s.isDone()).toBe(false)

  await w.clock.advance(SPEECH_MS)
  expect(w.texts()).toEqual(['A1', 'A2'])
  expect(await markerText(ui)).toBe('2/3')
  await w.clock.advance(SPEECH_MS)
  await w.clock.advance(SPEECH_MS)
  await s.finished
  expect(w.texts()).toEqual(['A1', 'A2', 'A3'])
  expect(w.most()).toBe(1)
  await ui.unmount()
})

test('pause stops the voice at once and nothing more is read; play resumes that section', async ($, on) => {
  const w = world(on)
  const ui = await $.ui.mount(BAR)
  await $.turn.start({ text: 'hi', turnId: 't1' })
  const s = w.step($, reply('A1', 'A2', 'A3'))
  await w.clock.settle()
  await w.clock.advance(SPEECH_MS) // now reading A2

  await ui.press({ key: 'toggle' })
  await w.clock.settle()
  expect(w.isPlaying()).toBe(false)
  expect(await label(ui, 'toggle')).toBe('▶')
  await s.finished // the turn goes on while paused

  // Another message while paused: kept, not read.
  const s2 = w.step($, reply('B1'))
  await s2.finished
  await w.clock.advance(SPEECH_MS * 5)
  expect(w.texts()).toEqual(['A1', 'A2'])

  await ui.press({ key: 'toggle' })
  await w.clock.settle()
  expect(w.texts()).toEqual(['A1', 'A2', 'A2'])
  expect(await label(ui, 'toggle')).toBe('⏸')
  await w.clock.advance(SPEECH_MS)
  await w.clock.advance(SPEECH_MS)
  await w.clock.advance(SPEECH_MS)
  expect(w.texts()).toEqual(['A1', 'A2', 'A2', 'A3', 'B1'])
  expect(w.most()).toBe(1)
  await ui.unmount()
})

test('after a turn ends, play reads it again from its first section', async ($, on) => {
  const w = world(on)
  const ui = await $.ui.mount(BAR)
  await $.turn.start({ text: 'hi', turnId: 't1' })
  const s = w.step($, reply('A1', 'A2'))
  await w.clock.advance(SPEECH_MS)
  await w.clock.advance(SPEECH_MS)
  await s.finished
  await $.turn.complete({ answer: reply('A1', 'A2'), durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  expect(await label(ui, 'toggle')).toBe('▶')
  expect(w.texts()).toEqual(['A1', 'A2']) // the final reply is not read twice

  await ui.press({ key: 'toggle' })
  await w.clock.settle()
  expect(w.texts()).toEqual(['A1', 'A2', 'A1'])
  expect(await markerText(ui)).toBe('1/2')
  await w.clock.advance(SPEECH_MS)
  await w.clock.advance(SPEECH_MS)
  expect(w.texts()).toEqual(['A1', 'A2', 'A1', 'A2'])
  expect(await label(ui, 'toggle')).toBe('▶')
  await ui.unmount()
})

test('next and previous move by section, then across turns', async ($, on) => {
  const w = world(on)
  const ui = await $.ui.mount(BAR)
  await $.turn.start({ text: 'one', turnId: 't1' })
  let s = w.step($, reply('A1', 'A2'))
  await w.clock.advance(SPEECH_MS * 2)
  await s.finished
  await $.turn.complete({ answer: reply('A1', 'A2'), durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await $.turn.start({ text: 'two', turnId: 't2' })
  s = w.step($, reply('B1', 'B2', 'B3'))
  await w.clock.advance(SPEECH_MS * 3)
  await s.finished
  await $.turn.complete({ answer: reply('B1', 'B2', 'B3'), durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })
  w.said.length = 0

  // On B3 (the last one read). Previous: B2, then B1, then the previous turn's A1.
  await ui.press({ key: 'prev' })
  await w.clock.settle()
  expect(w.texts()).toEqual(['B2'])
  expect(await markerText(ui)).toBe('2/3')
  await ui.press({ key: 'prev' })
  await w.clock.settle()
  await ui.press({ key: 'prev' })
  await w.clock.settle()
  expect(w.texts()).toEqual(['B2', 'B1', 'A1'])
  expect(await markerText(ui)).toBe('1/2')

  // Next: A2, then over to the next turn's B1.
  await ui.press({ key: 'next' })
  await w.clock.settle()
  await ui.press({ key: 'next' })
  await w.clock.settle()
  expect(w.texts()).toEqual(['B2', 'B1', 'A1', 'A2', 'B1'])
  expect(await markerText(ui)).toBe('1/3')

  // Left alone, it reads to the end of that turn and stops there.
  await w.clock.advance(SPEECH_MS * 5)
  expect(w.texts()).toEqual(['B2', 'B1', 'A1', 'A2', 'B1', 'B2', 'B3'])
  expect(w.most()).toBe(1)
  await ui.unmount()
})

test('a new prompt stops an old replay and reads the new turn (never stuck on the old one)', async ($, on) => {
  const w = world(on)
  const ui = await $.ui.mount(BAR)
  await $.turn.start({ text: 'one', turnId: 't1' })
  const s = w.step($, reply('A1', 'A2', 'A3', 'A4', 'A5'))
  await w.clock.advance(SPEECH_MS * 5)
  await s.finished
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })

  await ui.press({ key: 'toggle' }) // replay A1…
  await w.clock.settle()
  await w.clock.advance(SPEECH_MS * 3) // …now on A4
  expect(await markerText(ui)).toBe('4/5')

  await $.turn.start({ text: 'two', turnId: 't2' })
  await w.clock.settle()
  expect(w.isPlaying()).toBe(false)
  const s2 = w.step($, reply('B1'))
  await w.clock.settle()
  expect(w.texts().at(-1)).toBe('B1')
  expect(await markerText(ui)).toBe('1/1')
  await w.clock.advance(SPEECH_MS * 5)
  await s2.finished
  expect(w.texts().filter(t => t === 'A5')).toEqual(['A5']) // the old replay never resumed
  expect(w.most()).toBe(1)
  await ui.unmount()
})

test('pausing lasts one turn: the next prompt reads again', async ($, on) => {
  const w = world(on)
  const ui = await $.ui.mount(BAR)
  await $.turn.start({ text: 'one', turnId: 't1' })
  const s = w.step($, reply('A1'))
  await w.clock.settle()
  await ui.press({ key: 'toggle' })
  await s.finished
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })

  await $.turn.start({ text: 'two', turnId: 't2' })
  const s2 = w.step($, reply('B1'))
  await w.clock.advance(SPEECH_MS)
  await s2.finished
  expect(w.texts()).toEqual(['A1', 'B1'])
  await ui.unmount()
})

test('next on the newest section skips it, and the turn goes on', async ($, on) => {
  const w = world(on)
  const ui = await $.ui.mount(BAR)
  await $.turn.start({ text: 'one', turnId: 't1' })
  const s = w.step($, reply('A1'))
  await w.clock.settle()
  await ui.press({ key: 'next' })
  await w.clock.settle()
  expect(w.isPlaying()).toBe(false)
  await s.finished
  const s2 = w.step($, reply('A2'))
  await w.clock.advance(SPEECH_MS)
  await s2.finished
  expect(w.texts()).toEqual(['A1', 'A2'])
  await ui.unmount()
})

const voiceNames = async (ui: any) => {
  const out: string[] = []
  for (let i = 0; i < 8; i += 1) {
    const b = await ui.find({ key: `voice-${i}` })
    if (b) out.push(b.props.label)
  }
  return out
}

test('the settings button opens the voices: System default and only natural English voices', async ($, on) => {
  const w = world(on)
  const ui = await $.ui.mount(BAR)
  expect(await ui.find({ key: 'voice-0' })).toBeUndefined()
  await ui.press({ key: 'settings' })
  // Robotic (Samantha, Zarvox) and non-English (Amélie) voices are left out; at most four are offered.
  expect(await voiceNames(ui)).toEqual(['✓ Default', 'Ava', 'Aman', 'Evan', 'Jamie'])
  await ui.press({ key: 'voice-1' }) // Ava
  expect(await voiceNames(ui)).toEqual(['Default', '✓ Ava', 'Aman', 'Evan', 'Jamie'])
  await ui.press({ key: 'settings' })
  expect(await ui.find({ key: 'voice-0' })).toBeUndefined()
  await $.turn.start({ text: 'one', turnId: 't1' })
  const s = w.step($, reply('A1'))
  await w.clock.advance(SPEECH_MS)
  await s.finished
  expect(w.said[0]?.voice).toBe('Ava (Premium)')
  await ui.unmount()
})

test('interrupting the turn (Esc) silences the voice', async ($, on) => {
  const w = world(on)
  await $.turn.start({ text: 'one', turnId: 't1' })
  const s = w.step($, reply('A1', 'A2'))
  await w.clock.settle()
  expect(w.isPlaying()).toBe(true)
  const done = $.turn.complete({ answer: '', durationMs: 1, isAborted: true, turnId: 't1', reason: 'aborted' })
  await w.clock.settle()
  await done
  await s.finished
  expect(w.isPlaying()).toBe(false)
  await w.clock.advance(SPEECH_MS * 3)
  expect(w.texts()).toEqual(['A1'])
})

test('speech starts at once, without waiting for the wave to be measured', async ($, on) => {
  const w = world(on, 1500)
  await $.turn.start({ text: 'one', turnId: 't1' })
  const s = w.step($, reply('A1', 'A2'))
  await w.clock.settle()
  expect(w.texts()).toEqual(['A1'])
  await w.clock.advance(SPEECH_MS)
  expect(w.texts()).toEqual(['A1', 'A2'])
  await w.clock.advance(SPEECH_MS * 3)
  await s.finished
  expect(w.most()).toBe(1)
})

test('mashing the buttons never plays two voices, and paused always means silent', async ($, on) => {
  const w = world(on, 50)
  const ui = await $.ui.mount(BAR)
  let seed = 7
  const rand = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648
    return seed % n
  }
  const keys = ['prev', 'next', 'toggle', 'toggle', 'settings']
  for (let turn = 1; turn <= 3; turn += 1) {
    await $.turn.start({ text: 'p', turnId: 't' + turn })
    for (let m = 0; m < 3; m += 1) {
      const s = w.step($, reply('T' + turn + 'M' + m + 'a', 'T' + turn + 'M' + m + 'b'))
      for (let i = 0; i < 6; i += 1) {
        await ui.press({ key: keys[rand(keys.length)]! })
        await w.clock.advance(rand(3) * 400)
        if ((await label(ui, 'toggle')) === '▶') expect(w.isPlaying()).toBe(false)
      }
      await w.clock.advance(SPEECH_MS * 8)
      await s.finished
    }
    await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't' + turn, reason: 'answer' })
    await w.clock.advance(SPEECH_MS * 10)
    expect(w.isPlaying()).toBe(false)
    expect(await label(ui, 'toggle')).toBe('▶')
  }
  expect(w.most()).toBe(1)
  await ui.unmount()
})

test('the next section is measured only once the current one has been speaking for 2 seconds', async ($, on) => {
  const w = world(on, 100, 5000)
  await $.turn.start({ text: 'one', turnId: 't1' })
  const s = w.step($, reply('A1', 'A2', 'A3'))
  await w.clock.settle()
  expect(w.renders.length).toBe(0) // nothing renders while A1 starts
  await w.clock.advance(1900)
  expect(w.renders.length).toBe(0)
  for (let i = 0; i < 4; i += 1) await w.clock.advance(5000)
  await s.finished
  expect(w.renders.length).toBeGreaterThan(0)
  for (const r of w.renders) expect(r.at - r.speechAt).toBeGreaterThanOrEqual(2000)
})

test('a short section is not followed by a render that would land on the next start', async ($, on) => {
  const w = world(on, 100, 1000)
  await $.turn.start({ text: 'one', turnId: 't1' })
  const s = w.step($, reply('A1', 'A2', 'A3'))
  for (let i = 0; i < 5; i += 1) await w.clock.advance(1000)
  await s.finished
  expect(w.texts()).toEqual(['A1', 'A2', 'A3'])
  expect(w.renders.length).toBe(0)
})

test('the speaker button mutes this session across replies until pressed again', async ($, on) => {
  const w = world(on)
  const ui = await $.ui.mount(BAR)
  expect(await name(ui, 'mute')).toBe('🔊')
  await $.turn.start({ text: 'one', turnId: 't1' })
  const s = w.step($, reply('A1', 'A2'))
  await w.clock.settle()
  expect(w.isPlaying()).toBe(true)

  await ui.press({ key: 'mute' })
  await w.clock.settle()
  expect(w.isPlaying()).toBe(false)
  expect(await name(ui, 'mute')).toBe('🔇')
  expect(await label(ui, 'toggle')).toBe('▶')
  await s.finished
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })

  // Unlike pause, the mute survives a new prompt.
  await $.turn.start({ text: 'two', turnId: 't2' })
  const s2 = w.step($, reply('B1'))
  await w.clock.advance(SPEECH_MS * 3)
  await s2.finished
  expect(w.texts()).toEqual(['A1'])
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })

  await ui.press({ key: 'mute' })
  expect(await name(ui, 'mute')).toBe('🔊')
  await $.turn.start({ text: 'three', turnId: 't3' })
  const s3 = w.step($, reply('C1'))
  await w.clock.advance(SPEECH_MS)
  await s3.finished
  expect(w.texts()).toEqual(['A1', 'C1'])
  await ui.unmount()
})

test('play while muted unmutes and reads', async ($, on) => {
  const w = world(on)
  const ui = await $.ui.mount(BAR)
  await ui.press({ key: 'mute' })
  await $.turn.start({ text: 'one', turnId: 't1' })
  const s = w.step($, reply('A1'))
  await s.finished
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  expect(w.said.length).toBe(0)
  await ui.press({ key: 'toggle' })
  await w.clock.settle()
  expect(w.texts()).toEqual(['A1'])
  expect(await name(ui, 'mute')).toBe('🔊')
  await ui.unmount()
})

const FEW_VOICES = ['Samantha            en_US    # Hello!', 'Aman (English (India)) en_IN    # Hi, I’m Siri!'].join('\n')

test('settings offer to get more voices, which opens the Mac voice settings', async ($, on) => {
  const w = world(on, 0, SPEECH_MS, FEW_VOICES)
  const ui = await $.ui.mount(BAR)
  await $.turn.start({ text: 'one', turnId: 't1' })
  await ui.press({ key: 'settings' })
  expect(await voiceNames(ui)).toEqual(['✓ Default', 'Aman'])
  expect(await label(ui, 'tip-get')).toBe('Get more voices')
  await ui.press({ key: 'tip-get' })
  expect(w.opened).toEqual(['x-apple.systempreferences:com.apple.Accessibility-Settings.extension?SpokenContent'])
  await ui.unmount()
})

test('the bar draws on every surface', async ($, on) => {
  world(on)
  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...BAR, surface })
    expect(await name(ui, 'settings')).toBe('⚙️')
    expect(await name(ui, 'volume-open')).toBe('Volume: 100%')
    expect(await name(ui, 'mute')).toBe('🔊')
    await ui.unmount()
  }
})

test('while Claude asks a question, the bar steps aside and a status line shows the voice', async ($, on) => {
  const w = world(on)
  const QUESTION = { ...BAR, props: { ...BAR.props, hasSurvey: true } }
  // Stands for the engine, which draws its question box when the mod steps aside.
  on('ui.render', ($: any, e: any) => {
    const { Text } = $.ui.resolve(e)
    return <Text>Which image should I download?</Text>
  })
  const ui = await $.ui.mount(QUESTION)
  expect(await ui.find({ key: 'toggle' })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: /Which image/ }))?.text).toBe('Which image should I download?')
  expect(w.statuses.at(-1)).toBe('🔊 auto-voice · ready · Voice: Default')

  await $.turn.start({ text: 'one', turnId: 't1' })
  const s = w.step($, reply('A1', 'A2'))
  await w.clock.settle()
  expect(w.texts()).toEqual(['A1']) // the voice keeps reading under a question
  expect(w.statuses.at(-1)).toBe('🔊 auto-voice · reading 1/2 · Voice: Default')
  await w.clock.advance(SPEECH_MS * 3)
  await s.finished
  await ui.unmount()

  // Question answered: the bar is back and the status line is cleared.
  const bar = await $.ui.mount(BAR)
  expect(await bar.find({ key: 'toggle' })).toBeDefined()
  expect(w.statuses.at(-1)).toBeUndefined()
  await bar.unmount()
})

// The slider fills the wave's place; laid out at 20 cells, cell 0 is 5% (its least), each cell 5%
// more, cell 19 is 100%.
const slide = async (ui: any, x: number) => {
  if (!(await ui.find({ key: 'volume-slider' }))) await ui.press({ key: 'volume-open' })
  await ui.resize({ columns: 20, rows: 1, in: 'volume-slider' })
  await ui.pointer({ type: 'down', x, y: 0, button: 'left', in: 'volume-slider' })
  await ui.pointer({ type: 'up', x, y: 0, button: 'left', in: 'volume-slider' })
}

test('the Volume button pops a slider out beside it; sliding sets the volume, the button closes it', async ($, on) => {
  const w = world(on)
  const ui = await $.ui.mount(BAR)
  expect(await name(ui, 'volume-open')).toBe('Volume: 100%')
  expect(await ui.find({ key: 'volume-slider' })).toBeUndefined()
  await ui.press({ key: 'volume-open' })
  expect(await ui.find({ key: 'volume-slider' })).toBeDefined()
  await slide(ui, 7) // 40%
  expect(await name(ui, 'volume-open')).toBe('Volume: 40%')
  expect(await name(ui, 'mute')).toBe('🔉')
  expect(await ui.find({ key: 'volume-slider' })).toBeDefined() // stays open to adjust again
  await ui.press({ key: 'volume-open' })
  expect(await ui.find({ key: 'volume-slider' })).toBeUndefined()
  await $.turn.start({ text: 'one', turnId: 't1' })
  const s = w.step($, reply('A1'))
  await w.clock.settle()
  expect(w.said.at(-1)?.text.startsWith('[[volm 0.40]] A1')).toBe(true)
  await w.clock.advance(SPEECH_MS)
  await s.finished
  await slide(ui, 1)
  expect(await name(ui, 'volume-open')).toBe('Volume: 10%')
  expect(await name(ui, 'mute')).toBe('🔈')
  await slide(ui, 40) // past the end: 100%
  expect(await name(ui, 'mute')).toBe('🔊')
  // A drag shows its step as it goes and sets the level when the button comes up.
  await ui.pointer({ type: 'down', x: 19, y: 0, button: 'left', in: 'volume-slider' })
  await ui.pointer({ type: 'move', x: 11, y: 0, button: 'left', in: 'volume-slider' })
  expect(await name(ui, 'volume-open')).toBe('Volume: 100%')
  await ui.pointer({ type: 'up', x: 11, y: 0, button: 'left', in: 'volume-slider' })
  expect(await name(ui, 'volume-open')).toBe('Volume: 60%')
  await ui.unmount()
})

test('where no slider can be drawn, the Volume button opens five dots instead', async ($, on) => {
  world(on)
  const ui = await $.ui.mount({ ...BAR, surface: 'vscode' })
  await ui.press({ key: 'volume-open' })
  await ui.press({ key: 'vol-2' })
  expect(await name(ui, 'volume-open')).toBe('Volume: 40%')
  expect(await ui.find({ key: 'vol-1' })).toBeUndefined()
  await ui.unmount()
})

test('one click on the speaker still mutes, and setting a volume unmutes', async ($, on) => {
  world(on)
  const ui = await $.ui.mount(BAR)
  await ui.press({ key: 'mute' })
  expect(await name(ui, 'mute')).toBe('🔇')
  expect(await name(ui, 'volume-open')).toBe('Volume: muted')
  await ui.press({ key: 'mute' })
  expect(await name(ui, 'mute')).toBe('🔊')
  await ui.press({ key: 'mute' })
  await slide(ui, 11)
  expect(await name(ui, 'mute')).toBe('🔉')
  expect(await name(ui, 'volume-open')).toBe('Volume: 60%')
  await ui.unmount()
})

test('changing the volume while it reads pauses 2 seconds, then goes on from a few words back', async ($, on) => {
  const w = world(on, 0, SPEECH_MS * 5)
  const ui = await $.ui.mount(BAR)
  await $.turn.start({ text: 'one', turnId: 't1' })
  const words = 'A1 one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'
  w.step($, words + '\n\n' + para('A2'))
  await w.clock.settle()
  expect(w.said.length).toBe(1)
  // Its estimated length is about 7.4 seconds; stopped 3.7 seconds in, it had reached about halfway.
  await w.clock.advance(3700)
  await slide(ui, 11) // 60%
  await w.clock.settle()
  expect(w.isPlaying()).toBe(false)
  // Moving it again within the pause waits out that change too.
  await w.clock.advance(1500)
  await slide(ui, 11)
  await w.clock.advance(1500)
  expect(w.said.length).toBe(1)
  await w.clock.advance(600)
  await w.clock.settle()
  expect(w.said.length).toBe(2)
  const resumed = w.said.at(-1)?.text ?? ''
  expect(resumed.startsWith('[[volm 0.60]] ')).toBe(true)
  // One long sentence with no full stop: about halfway in, it goes back to its start.
  const first = resumed.replace('[[volm 0.60]] ', '').split(' ')[0]
  expect(first).toBe('A1')
  expect(resumed.endsWith('nineteen.')).toBe(true)
  expect(w.most()).toBe(1)
  // The next section is read whole, at the volume.
  await w.clock.advance(SPEECH_MS * 5)
  await w.clock.settle()
  expect(w.said.at(-1)?.text.startsWith('[[volm 0.60]] A2')).toBe(true)
  // Previous goes back to the very start of a section.
  await ui.press({ key: 'prev' })
  await w.clock.settle()
  expect(w.said.at(-1)?.text.startsWith('[[volm 0.60]] A1 one')).toBe(true)
  await ui.unmount()
})

test('a Siri voice that ignores the volume in the text is played through afplay at the volume', async ($, on) => {
  const w = world(on, 0, SPEECH_MS, VOICE_LIST, ['Aman (English (India))'])
  const ui = await $.ui.mount(BAR)
  await ui.press({ key: 'settings' })
  await ui.press({ key: 'voice-2' }) // Default, Ava, Aman
  expect(await voiceNames(ui)).toContain('✓ Aman')
  await slide(ui, 7)
  await $.turn.start({ text: 'one', turnId: 't1' })
  const s = w.step($, reply('A1'))
  await w.clock.settle()
  expect(w.said.length).toBe(0)
  expect(w.played.at(-1)?.volume).toBe('0.40')
  expect(w.played.at(-1)?.text.startsWith('A1')).toBe(true)
  // Pause stops the afplay voice at once.
  await ui.press({ key: 'toggle' })
  await w.clock.settle()
  expect(w.isPlaying()).toBe(false)
  void s
  await ui.unmount()
})

test('Volume and settings open in the same place, so opening one closes the other', async ($, on) => {
  world(on)
  const ui = await $.ui.mount(BAR)
  await ui.press({ key: 'volume-open' })
  expect(await ui.find({ key: 'volume-slider' })).toBeDefined()
  await ui.press({ key: 'settings' })
  expect(await ui.find({ key: 'volume-slider' })).toBeUndefined()
  expect(await ui.find({ key: 'voice-0' })).toBeDefined()
  await ui.press({ key: 'volume-open' })
  expect(await ui.find({ key: 'voice-0' })).toBeUndefined()
  expect(await ui.find({ key: 'volume-slider' })).toBeDefined()
  await ui.unmount()
})

test('after a volume change it reads the sentence it stopped in again, from its start', async ($, on) => {
  const w = world(on, 0, SPEECH_MS * 5)
  const ui = await $.ui.mount(BAR)
  await $.turn.start({ text: 'one', turnId: 't1' })
  w.step($, 'A1 one two three. Four five six, seven eight nine ten eleven twelve. Thirteen fourteen fifteen sixteen seventeen eighteen.')
  await w.clock.settle()
  await w.clock.advance(4800)
  await slide(ui, 11)
  await w.clock.advance(2100)
  await w.clock.settle()
  expect(w.said.at(-1)?.text.startsWith('[[volm 0.60]] Four five six,')).toBe(true)
  await ui.unmount()
})

test('in a very long sentence it goes back a few words instead of to the far-off start', async ($, on) => {
  const w = world(on, 0, 60000)
  const ui = await $.ui.mount(BAR)
  await $.turn.start({ text: 'one', turnId: 't1' })
  const many = Array.from({ length: 60 }, (_, i) => `w${i}`).join(' ')
  w.step($, 'A1 ' + many)
  await w.clock.settle()
  await w.clock.advance(15000) // about two thirds of the way in
  await slide(ui, 11)
  await w.clock.advance(2100)
  await w.clock.settle()
  const first = (w.said.at(-1)?.text ?? '').replace('[[volm 0.60]] ', '').split(' ')[0] ?? ''
  const at = Number(first.slice(1))
  expect(first.startsWith('w')).toBe(true)
  expect(at).toBeGreaterThan(20)
  await ui.unmount()
})

test('in a cloud session (CLAUDE_CODE_REMOTE) nothing is read and there is no bar', async ($, on) => {
  const w = world(on)
  on('env.get', (_: unknown, e: any) => ({ value: e.name === 'CLAUDE_CODE_REMOTE' ? 'true' : undefined }))
  const ui = await $.ui.mount(BAR)
  expect(await ui.find({ key: 'toggle' })).toBeFalsy()
  await $.turn.start({ text: 'hi', turnId: 't1' })
  const s = w.step($, reply('A1', 'A2'))
  await s.finished
  expect(w.said).toEqual([])
  expect(w.isPlaying()).toBe(false)
  await ui.unmount()
})

test('on the hosted server the mod is off too', async ($, on) => {
  const w = world(on)
  on('session.info', () => ({ value: { transcriptPath: '', isHosted: true } }))
  const ui = await $.ui.mount(BAR)
  expect(await ui.find({ key: 'toggle' })).toBeFalsy()
  await $.turn.start({ text: 'hi', turnId: 't1' })
  const s = w.step($, reply('A1'))
  await s.finished
  expect(w.said).toEqual([])
  await ui.unmount()
})

// ---- Mute is remembered per chat ----

const chatWorld = (on: any, initial: string, saved: Record<string, unknown> = {}) => {
  const w = world(on, 0, SPEECH_MS, VOICE_LIST, [], saved)
  const current = { id: initial }
  on('session.id', () => ({ value: current.id }))
  return { w, current, store: w.store }
}
const speakOnce = async ($: any, w: any, turnId: string, text: string) => {
  await $.turn.start({ text: 'go', turnId })
  const s = w.step($, reply(text))
  await w.clock.advance(SPEECH_MS * 2)
  await s.finished
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId, reason: 'answer' })
}

test('a muted chat stays muted when you come back to it, and other chats are not muted', async ($, on) => {
  const { w, current, store } = chatWorld(on, 'chat-A')
  const ui = await $.ui.mount(BAR)
  await $.turn.start({ text: 'one', turnId: 't1' })
  await ui.press({ key: 'mute' })
  expect(store.get('mutedChats')).toEqual(['chat-A'])
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })

  current.id = 'chat-B'
  await speakOnce($, w, 't2', 'B1')
  expect(await name(ui, 'mute')).toBe('🔊')
  expect(w.texts()).toEqual(['B1'])

  current.id = 'chat-A'
  await speakOnce($, w, 't3', 'A1')
  expect(await name(ui, 'mute')).toBe('🔇')
  expect(w.texts()).toEqual(['B1'])
  await ui.unmount()
})

test('a chat saved as muted starts muted, as after a restart', async ($, on) => {
  const { w } = chatWorld(on, 'chat-A', { mutedChats: ['chat-A', 'chat-Z'] })
  const ui = await $.ui.mount(BAR)
  await speakOnce($, w, 't1', 'A1')
  expect(w.said).toEqual([])
  expect(await name(ui, 'mute')).toBe('🔇')
  await ui.unmount()
})

test('unmuting forgets the chat, so it is not muted next time', async ($, on) => {
  const { store } = chatWorld(on, 'chat-A', { mutedChats: ['chat-A', 'chat-Z'] })
  const ui = await $.ui.mount(BAR)
  await $.turn.start({ text: 'one', turnId: 't1' })
  expect(await name(ui, 'mute')).toBe('🔇')
  await ui.press({ key: 'mute' })
  expect(store.get('mutedChats')).toEqual(['chat-Z'])
  await ui.unmount()
})

// ---- Text as it is said ----

const spoken = async ($: any, on: any, text: string) => {
  const w = world(on)
  await $.turn.start({ text: 'go', turnId: 't1' })
  const s = w.step($, text)
  await w.clock.advance(SPEECH_MS * 2)
  await s.finished
  return w.said.map(x => x.text).join(' ')
}

test('headings and list items each end with a stop, so the voice breathes between them', async ($, on) => {
  const said = await spoken($, on, '## What changed\n\n- **Fixed** the bug\n- Updated the tests\n1. Pushed it\nThat is all')
  expect(said).toBe('What changed. Fixed the bug. Updated the tests. 1. Pushed it. That is all.')
})

test('hyphens, ranges and minus signs are left for the voice to read', async ($, on) => {
  const said = await spoken($, on, 'It is -5 degrees, takes 3-4 days and was built on 2026-12-18 with auto-voice.')
  expect(said).toBe('It is -5 degrees, takes 3-4 days and was built on 2026-12-18 with auto-voice.')
})

test('dashes become pauses, arrows and tildes become words, wrapped lines stay one sentence', async ($, on) => {
  const said = await spoken($, on, 'It works — mostly. Go to Settings > Voice and wait ~5 minutes, then old -> new and this line\nwraps on.')
  expect(said).toBe('It works, mostly. Go to Settings, Voice and wait about 5 minutes, then old to new and this line wraps on.')
})

test('a table is read row by row without its dividers', async ($, on) => {
  const said = await spoken($, on, '| Voice | Cost |\n|---|---|\n| Siri | Free |\n\n---')
  expect(said).toBe('Voice, Cost. Siri, Free.')
})

test('a voice macOS marks as premium is offered even when its name does not say so', async ($, on) => {
  const list = 'Samantha            en_US    # Hello! My name is Samantha.\nTara                en_IN    # Hello! My name is Tara.'
  world(on, 0, SPEECH_MS, list, [], {}, ['Tara (English (India))|en_IN'])
  const ui = await $.ui.mount(BAR)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await ui.press({ key: 'settings' })
  expect(await name(ui, 'voice-1')).toBe('Tara')
  expect(await ui.find({ key: 'voice-2' })).toBeFalsy()
  await ui.unmount()
})

// ---- Only read the ask ----

const SESSION_CWD = '/Users/biku/Documents/Extra/claude-mod-auto-voice'

async function askWorld(
  $: any,
  on: any,
  opts: { title?: string; transcript?: string; saved?: Record<string, unknown>; cwd?: string; id?: string; hosted?: boolean } = {},
) {
  const w = world(on, 0, SPEECH_MS, VOICE_LIST, [], opts.saved ?? { onlyReadAsk: true })
  const cwd = opts.cwd ?? SESSION_CWD
  on('session.id', () => ({ value: opts.id ?? 'chat-ask' }))
  const transcriptPath = opts.transcript !== undefined || opts.title !== undefined ? '/tmp/auto-voice-test-transcript.jsonl' : ''
  on('session.info', () => ({ value: { transcriptPath, isHosted: opts.hosted === true } }))
  on('session.cwd', () => ({ value: cwd }))
  on('session.root', () => ({ value: cwd }))
  const transcript = opts.transcript ?? (opts.title ? JSON.stringify({ type: 'custom-title', customTitle: opts.title }) + '\n' : undefined)
  if (transcript !== undefined) {
    on('fs.read', (_: unknown, e: any) => ({ value: e.path === transcriptPath ? transcript : '' }))
  }
  await $.session.start({ cwd, surface: 'terminal', isInteractive: true })
  return w
}

const finishSpeech = async (w: any, times = 8) => {
  for (let i = 0; i < times; i += 1) {
    await w.clock.advance(SPEECH_MS)
    await w.clock.settle()
  }
}

const spokenAll = (w: any) => w.said.map((x: any) => x.text).join(' ')

const askQuestion = ($: any, question: string, options: string[] = []) =>
  $.tool.call({
    tool: 'AskUserQuestion',
    questions: [{ question, header: 'Question', multiSelect: false, options: options.map(label => ({ label, description: '' })) }],
  })

test('the Only read the ask toggle starts off and is saved for every chat', async ($, on) => {
  const w = world(on)
  on('session.id', () => ({ value: 'chat-A' }))
  on('session.info', () => ({ value: { transcriptPath: '', isHosted: false } }))
  const ui = await $.ui.mount(BAR)
  expect(await ui.find({ key: 'only-ask' })).toBeUndefined()
  await ui.press({ key: 'settings' })
  expect(await name(ui, 'only-ask')).toBe('Only read the ask')
  await ui.press({ key: 'only-ask' })
  expect(await name(ui, 'only-ask')).toBe('✓ Only read the ask')
  expect(w.store.get('onlyReadAsk')).toBe(true)
  await ui.press({ key: 'only-ask' })
  expect(await name(ui, 'only-ask')).toBe('Only read the ask')
  expect(w.store.get('onlyReadAsk')).toBe(false)
  await ui.unmount()
})

test('the saved only-read-the-ask choice is loaded when a chat starts', async ($, on) => {
  await askWorld($, on, { saved: { onlyReadAsk: true } })
  const ui = await $.ui.mount(BAR)
  await ui.press({ key: 'settings' })
  expect(await name(ui, 'only-ask')).toBe('✓ Only read the ask')
  await ui.unmount()
})

test('with only-the-ask on, a working turn is silent until AskUserQuestion says name, summary, question and options once', async ($, on) => {
  const w = await askWorld($, on, {
    transcript:
      JSON.stringify({ type: 'custom-title', customTitle: 'Old Name' }) +
      '\n' +
      JSON.stringify({ type: 'custom-title', customTitle: 'Auto Voice Mod' }) +
      '\n',
  })
  await $.turn.start({ text: 'go', turnId: 't1' })
  const s = w.step($, 'The pause fix is installed, but it is not on GitHub yet.')
  await s.finished
  expect(w.said).toEqual([])

  await askQuestion($, 'push this update so your friend gets it too?', ['yes, push it', 'not yet'])
  await w.clock.settle()
  expect(w.isPlaying()).toBe(true)
  await finishSpeech(w)
  expect(spokenAll(w)).toBe(
    'The Auto Voice Mod chat is asking. The pause fix is installed, but it is not on GitHub yet. Question: push this update so your friend gets it too? Option one: yes, push it. Option two: not yet.',
  )

  // The closing text repeats the question: it is not said a second time.
  await $.turn.complete({ answer: 'push this update so your friend gets it too?', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await w.clock.settle()
  await finishSpeech(w)
  expect(spokenAll(w).match(/is asking/g)?.length).toBe(1)
})

test('with only-the-ask off, tool asks are not announced and replies read as before', async ($, on) => {
  const w = await askWorld($, on, { saved: {} })
  const ui = await $.ui.mount(BAR)
  await $.turn.start({ text: 'go', turnId: 't1' })
  const s = w.step($, reply('A1'))
  await w.clock.settle()
  await askQuestion($, 'Should I continue?', ['yes', 'no'])
  await w.clock.settle()
  expect(w.texts()).toEqual(['A1'])
  expect(spokenAll(w)).toContain('A1')
  expect(spokenAll(w)).not.toContain('is asking')
  await w.clock.advance(SPEECH_MS * 3)
  await s.finished
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await ui.unmount()
})

test('a plain reply ending in a question is announced at turn end with its options; no question stays silent', async ($, on) => {
  const w = await askWorld($, on, { title: 'Notes' })
  await $.turn.start({ text: 'go', turnId: 't1' })
  const text = 'I saved the notes in your folder.\n\nShould I open the notes now?\n\n- yes, open them\n- not yet'
  const s = w.step($, text)
  await s.finished
  expect(w.said).toEqual([])
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await w.clock.settle()
  await finishSpeech(w)
  expect(spokenAll(w)).toBe(
    'The Notes chat is asking. I saved the notes in your folder. Question: Should I open the notes now? Option one: yes, open them. Option two: not yet.',
  )

  const before = w.said.length
  await $.turn.start({ text: 'again', turnId: 't2' })
  const s2 = w.step($, 'Everything is done and nothing else changed.')
  await s2.finished
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })
  await w.clock.settle()
  await finishSpeech(w, 3)
  expect(w.said.length).toBe(before)
})

test('wrap_up says recap, ask and labels; an action with no label is named; no ask says nothing', async ($, on) => {
  const w = await askWorld($, on, { title: 'Auto Voice Mod' })
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.tool.call({
    tool: 'mcp__ccd_turn__wrap_up',
    recap: 'Two files changed and the tests pass.',
    ask: 'Approve these changes?',
    actions: [{ label: 'Approve, rebuild', action: 'new_session' }, { action: 'commit' }, { label: 'Change some first' }],
  })
  await w.clock.settle()
  await finishSpeech(w)
  expect(spokenAll(w)).toBe(
    'The Auto Voice Mod chat is asking. Two files changed and the tests pass. Question: Approve these changes? Option one: Approve, rebuild. Option two: commit. Option three: Change some first.',
  )
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })

  const before = w.said.length
  await $.turn.start({ text: 'again', turnId: 't2' })
  await $.tool.call({ tool: 'mcp__ccd_turn__wrap_up', recap: 'Only finished the work.', actions: [{ label: 'ok' }] })
  await w.clock.settle()
  await finishSpeech(w, 3)
  expect(w.said.length).toBe(before)
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })
})

test('AskUserQuestion speaks four questions with up to four options each, and the tool does not wait for speech', async ($, on) => {
  const w = await askWorld($, on, { title: 'Auto Voice Mod' })
  await $.turn.start({ text: 'go', turnId: 't1' })
  const opt = (label: string) => ({ label, description: '' })
  await $.tool.call({
    tool: 'AskUserQuestion',
    questions: [
      { question: 'First question?', header: 'One', multiSelect: false, options: [opt('a'), opt('b'), opt('c'), opt('d'), opt('e')] },
      { question: 'Second question?', header: 'Two', multiSelect: false, options: [opt('f'), opt('g')] },
    ],
  })
  await w.clock.settle()
  expect(w.isPlaying()).toBe(true) // it spoke when the call appeared, before the tool returned an answer
  await finishSpeech(w)
  expect(spokenAll(w)).toBe(
    'The Auto Voice Mod chat is asking. Question one: First question? Option one: a. Option two: b. Option three: c. Option four: d. Question two: Second question? Option one: f. Option two: g.',
  )
})

test('a wrap_up ask and a question in the closing text speak once', async ($, on) => {
  const w = await askWorld($, on, { title: 'Auto Voice Mod' })
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.tool.call({ tool: 'mcp__ccd_turn__wrap_up', recap: 'The change is ready.', ask: 'Push it?', actions: [{ label: 'push' }] })
  await w.clock.settle()
  await finishSpeech(w)
  const first = spokenAll(w)
  await $.turn.complete({ answer: 'Push it now?', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await w.clock.settle()
  await finishSpeech(w)
  expect(spokenAll(w)).toBe(first)
  expect(first.match(/is asking/g)?.length).toBe(1)
})

test('the chat name falls back to session_title from SessionStart, then to the project folder name', async ($, on) => {
  const w = await askWorld($, on, { title: '' })
  await $.classic.SessionStart({ source: 'startup', session_title: 'Classic Title' })
  await $.turn.start({ text: 'go', turnId: 't1' })
  await askQuestion($, 'Should we start?')
  await w.clock.settle()
  await finishSpeech(w)
  expect(spokenAll(w)).toContain('The Classic Title chat is asking. Question: Should we start?')
})

test('with no title at all the chat name is the project folder name', async ($, on) => {
  const w = await askWorld($, on, { cwd: '/Users/biku/Documents/Extra/notes' })
  await $.turn.start({ text: 'go', turnId: 't1' })
  await askQuestion($, 'Should we start?')
  await w.clock.settle()
  await finishSpeech(w)
  expect(spokenAll(w)).toContain('The notes chat is asking. Question: Should we start?')
})

test('a muted chat stays silent for asks too', async ($, on) => {
  const w = await askWorld($, on, { title: 'Auto Voice Mod', id: 'chat-ask', saved: { onlyReadAsk: true, mutedChats: ['chat-ask'] } })
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.tool.call({ tool: 'AskUserQuestion', questions: [{ question: 'Push it?', header: 'Question', multiSelect: false, options: [{ label: 'yes', description: '' }] }] })
  await w.clock.settle()
  await finishSpeech(w, 3)
  expect(w.said).toEqual([])
  expect(w.lockHeld()).toBe(false)
})

test('a cloud session stays off even when only-read-the-ask is saved on', async ($, on) => {
  const w = world(on, 0, SPEECH_MS, VOICE_LIST, [], { onlyReadAsk: true })
  let hosted = false
  on('session.id', () => ({ value: 'chat-cloud' }))
  on('session.info', () => ({ value: { transcriptPath: '', isHosted: hosted } }))
  on('session.cwd', () => ({ value: SESSION_CWD }))
  on('env.get', (_: unknown, e: any) => ({ value: e.name === 'CLAUDE_CODE_REMOTE' ? '' : undefined }))
  await $.session.start({ cwd: SESSION_CWD, surface: 'terminal', isInteractive: true })
  hosted = true
  await $.session.start({ cwd: SESSION_CWD, surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'AskUserQuestion', questions: [{ question: 'Push it?', header: 'Question', multiSelect: false, options: [{ label: 'yes', description: '' }] }] })
  await w.clock.settle()
  await finishSpeech(w, 3)
  expect(w.said).toEqual([])
  expect(w.lockHeld()).toBe(false)
})

test('stopping a chat stops only its own voice, never another chat voice', async ($, on) => {
  const w = world(on)
  on('session.id', () => ({ value: 'chat-mine' }))
  on('session.info', () => ({ value: { transcriptPath: '', isHosted: false } }))
  const ui = await $.ui.mount(BAR)
  void w.addForeignVoice('auto-voice-say-other-chat-99')
  await $.turn.start({ text: 'go', turnId: 't1' })
  const s = w.step($, reply('A1'))
  await w.clock.settle()
  expect(w.ownPlaying()).toBe(true)
  expect(w.otherPlaying()).toBe(true)

  await ui.press({ key: 'mute' })
  await w.clock.settle()
  expect(w.ownPlaying()).toBe(false)
  expect(w.otherPlaying()).toBe(true)
  expect(w.pkills.some(p => p[0] === '-x' && p[1] === 'say')).toBe(false)
  expect(w.pkills.some(p => p[0] === '-f' && (p[1] ?? '').includes('auto-voice-say-'))).toBe(true)
  w.stopForeign()
  await w.clock.settle()
  await s.finished
  await ui.unmount()
})

test('two chats asking at once wait for the shared lock and speak one after the other', async ($, on) => {
  const w = await askWorld($, on, { title: 'Auto Voice Mod' })
  w.holdAskLock() // another chat is asking right now
  await $.turn.start({ text: 'go', turnId: 't1' })
  await askQuestion($, 'Go?', ['yes', 'no'])
  await w.clock.settle()
  await w.clock.advance(300)
  await w.clock.settle()
  expect(w.said).toEqual([])
  expect(w.lockHeld()).toBe(true)

  w.releaseAskLock()
  await w.clock.advance(130)
  await w.clock.settle()
  expect(w.lockHeld()).toBe(true) // this chat took its turn
  expect(w.isPlaying()).toBe(true)
  await finishSpeech(w)
  expect(spokenAll(w)).toContain('The Auto Voice Mod chat is asking. Question: Go? Option one: yes. Option two: no.')
  expect(w.lockHeld()).toBe(false) // freed when the ask finished
})

test('pause, skip and volume work on what an ask said', async ($, on) => {
  const w = await askWorld($, on, { title: 'Auto Voice Mod' })
  const ui = await $.ui.mount(BAR)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await askQuestion($, 'Go?', ['yes', 'no'])
  await w.clock.settle()
  expect(w.isPlaying()).toBe(true)

  await ui.press({ key: 'toggle' }) // pause
  await w.clock.settle()
  expect(w.isPlaying()).toBe(false)
  expect(await label(ui, 'toggle')).toBe('▶')
  expect(w.lockHeld()).toBe(false)

  await ui.press({ key: 'toggle' }) // play
  await w.clock.settle()
  expect(w.isPlaying()).toBe(true)

  await ui.press({ key: 'next' }) // skip to the question and options
  await w.clock.settle()
  expect(w.isPlaying()).toBe(true)
  expect(w.said.at(-1)?.text).toContain('Question: Go?')

  await slide(ui, 11) // 60% while it reads
  await w.clock.advance(2100)
  await w.clock.settle()
  expect(w.said.at(-1)?.text.startsWith('[[volm 0.60]] Question: Go?')).toBe(true)
  await w.clock.advance(SPEECH_MS * 3)
  await w.clock.settle()
  await ui.unmount()
})

// ---- Say it, don't spell it ----

test('paths, commit codes and long ids are said plainly', async ($, on) => {
  const said = await spoken(
    $,
    on,
    'Edit hooks/register.tsx:42 and read /Users/biku/Documents/Extra/notes.md. Fixed in c84a1b0 for a86518c2-4024-4aac-... today.',
  )
  expect(said).toBe('Edit register, line 42 and read notes. Fixed in a commit for an id today.')
})

test('shell commands are said as a command, in code or plain text', async ($, on) => {
  const said = await spoken(
    $,
    on,
    'Run `claude plugin update auto-voice@claude-mod-auto-voice` then plain claude plugin update auto-voice@claude-mod-auto-voice now.',
  )
  expect(said).toBe('Run a command then plain a command now.')
})

test('plain words that only look like commands are left as prose', async ($, on) => {
  const said = await spoken(
    $,
    on,
    'Run `git status`, then npm install, and make sure curl up on the couch with node one works.',
  )
  expect(said).toBe('Run a command, then a command, and make sure curl up on the couch with node one works.')
})

test('ordinary numbers, dates, money, ranges and minus signs are left alone', async ($, on) => {
  const said = await spoken(
    $,
    on,
    'It is -5 degrees on 2026-12-18, costs $5 to $10, covers 3-4 days and 1,000 steps.',
  )
  expect(said).toBe('It is -5 degrees on 2026-12-18, costs $5 to $10, covers 3-4 days and 1,000 steps.')
})

test('technical text in an ask announcement is shortened too', async ($, on) => {
  const w = await askWorld($, on, { title: 'Auto Voice Mod' })
  await $.turn.start({ text: 'go', turnId: 't1' })
  const s = w.step($, 'I checked c84a1b0 and /Users/biku/Documents/Extra/notes.md.')
  await s.finished
  await askQuestion($, 'Push a86518c2-4024-4aac-... from hooks/register.tsx:42?', [
    '`claude plugin update auto-voice@claude-mod-auto-voice`',
    'not yet',
  ])
  await w.clock.settle()
  await finishSpeech(w)
  expect(spokenAll(w)).toBe(
    'The Auto Voice Mod chat is asking. I checked a commit and notes. Question: Push an id from register, line 42? Option one: a command. Option two: not yet.',
  )
})

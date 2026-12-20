<img src="logo.jpg" alt="auto-voice logo" width="120">

# auto-voice

A Claude Code mod that reads Claude's replies aloud as they appear, so you never have to click a speaker button.

![The auto-voice bar](explainer.png)

- **Every reply, read aloud** section by section, while Claude is still working (with **Only read the ask** turned off).
- **Only read the ask.** On by default, so there is no play-by-play; turn it off in **⚙️** to hear every reply. Nothing is read while Claude works. When Claude stops to ask you something, the voice says the chat's name, a short version of what it did, the question and the options. A reply that ends on a question is read the same way; a turn with no question stays silent. The choice is saved for every chat. Muted chats stay silent for asks too, and pausing, skipping and volume work on what was said.
- **Say it, don't spell it.** Paths, line numbers, long ids, commit codes and shell commands are read the way a person would say them: "register, line 42", "an id", "a commit", "a command". Ordinary numbers, dates, money, ranges and minus signs are left alone.
- **A small bar above the prompt:** 🔊 ⏮ ⏸/▶ ⏭, a section counter such as `2/3`, a row of dots that pulse with the voice, a **Volume** button and a **⚙️** settings button.
- **⏮ / ⏭** move between sections of a reply, then on to the previous or next reply.
- **⏸ / ▶** pause and resume. Pausing lasts one reply, so your next message is read again. After a reply has finished, ▶ reads it again from the start.
- **🔊 / 🔇** mute the whole chat, across replies, until you press it again. The mute is remembered for that chat: come back to it later, or restart, and it is still muted. Other chats keep talking. The icon also shows the volume: 🔈 low, 🔉 medium, 🔊 high.
- **Volume** opens a slider in place of the dots. Click or drag it to set the volume, from 5% to 100%. If it is reading, the voice pauses for 2 seconds, then reads the sentence it stopped in again, from its start, at the new volume. Click **Volume** again to close it. The level is remembered across sessions.
- **⚙️** opens the voices in place of the dots: your Mac's default voice and any natural Premium, Enhanced or Siri voices you have installed. Click one to use it from the next section. **Get more voices** opens the settings page where you can download more. The panel also has the **Only read the ask** toggle. The ⚙️ shows brighter while you have fewer than four natural voices.
- **Off in cloud sessions.** In a cloud session, including a scheduled task that runs in one, the mod stays completely off: no voice and no bar.
- **When Claude asks a question,** the bar steps aside for the question box and a short line under the prompt shows what the voice is doing.

It uses your Mac's built-in voice, so it costs no tokens and sends nothing anywhere.

## Requirements

- macOS (it uses the built-in `say` voice).
- Claude Code with mods, in the terminal or the desktop app's Code tab.
- Optional: `python3`, which comes with Apple's command line tools. The dots use it to measure the voice. Without it, the dots follow an estimate of the words instead.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install auto-voice --marketplace stha-hardik/claude-mod-auto-voice
```

From a shell:

```bash
claude plugin install auto-voice --marketplace stha-hardik/claude-mod-auto-voice
```

In the desktop app, where `/plugin` does not run: click + next to the prompt box, then Plugins, Add marketplace with `stha-hardik/claude-mod-auto-voice`, then Add plugin.

Answer `y` to add the marketplace, then pick the user scope so it works in every session. Open a new chat afterwards, and turn on automatic updates (below) so you get new versions.

## Turn on automatic updates

Claude Code doesn't update mods from other people's marketplaces on its own until you switch it on, once:

1. In a Claude Code session, type `/plugin`.
2. Open the **Marketplaces** tab and select **claude-mod-auto-voice**.
3. Turn **auto-update** on.

From then on, a few minutes after you start a session, Claude Code fetches any new version of auto-voice and shows **Plugin updated**. Run `/reload-plugins` to use it straight away, or it loads the next time you start Claude Code.

To update by hand instead, run:

```bash
claude plugin update auto-voice@claude-mod-auto-voice
```

## Get updates

New mods and updates first, by email: [Hardik Shrestha](https://shresthahardik.substack.com)

## Better voices

Apple's natural voices are free. Open **System Settings → Accessibility → Read & Speak** (called Spoken Content on older macOS), click the **(i)** next to **System Voice**, then **Manage Voices**, and download English voices marked **Premium** or **Enhanced**. auto-voice picks them up in your next session; open ⚙️ to choose one.

## Settings

The starting voice can also be set in the config menu, under **auto-voice → Voice**.

## Licence

MIT. See [LICENSE](LICENSE).

![Make Claude Speak.](cover.jpg)

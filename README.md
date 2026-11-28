# Amp Excalidraw plugin

An [Amp](https://ampcode.com) plugin that adds an Amp thread to your [excalidraw.com](https://excalidraw.com) live-collaboration session. The thread joins the room as the collaborator "Amp". It can see the canvas, draw on it, edit it, and answer when you write `@amp` on the board.

## Use it

1. In Excalidraw, click **Share → Live collaboration → Start session** and copy the link.
2. In an Amp thread, open the command palette and run **Excalidraw: Join board**, then paste the link. You can also paste the link into a message and ask Amp to join it.
3. Ask for things in the thread ("draw a binary tree", "check what I drew"), or write `@amp …` anywhere on the board.

The thread can:

- **See the board.** It gets every element with its ID, position, size, text, and colors, what other people changed since it last looked, and a rendered image of the canvas.
- **Draw.** It can draw rectangles, ellipses, and diamonds with labels, plus text, lines, and arrows. Arrows attach to shapes and follow them when anyone moves them.
- **Edit.** It can move, resize, recolor, relabel, or delete elements. Labels and attached arrows move with them.
- **Show where it works.** Collaborators see Amp's cursor and what it has selected.
- **React to the board.**
  - Text that mentions `@amp` starts a turn once the text stops changing. The text can be free text or a label inside a shape.
  - Other edits add a **See board changes** button above the composer.

Run **Excalidraw: Leave board** to disconnect.

## Install

The plugin is a directory plugin. Its directory must be named `excalidraw`, because the tools are behind the bundled skill `excalidraw:board`.

**Everywhere you use Amp (personal plugins).** Ask Amp in any thread:

```text copy Copy Prompt
Add the plugin from https://github.com/yusufpapurcu/amp-excalidraw-plugin to my personal plugins as the "excalidraw" directory plugin, then push it.
```

**On one machine (system plugins):**

```sh copy Copy Command
git clone https://github.com/yusufpapurcu/amp-excalidraw-plugin ~/.config/amp/plugins/excalidraw
```

**In one project:** clone it into `.amp/plugins/excalidraw` in the project.

Then reload plugins: run `plugins: reload` from the command palette, or ask Amp to reload them.

### Requirements

- The machine that runs Amp, for example an Amp orb, needs network access to `oss-collab.excalidraw.com` (live sync) and `firestore.googleapis.com` (the saved copy of the board).
- The rendered image needs ImageMagick (`magick` or `convert`). Without it, the thread still gets the element list.

## How it works

- `room.ts` speaks excalidraw.com's collaboration protocol:
  - It sends Socket.IO v4 messages over a WebSocket to the public collaboration server.
  - It encrypts and decrypts everything with AES-GCM, using the key in the link's `#room=<id>,<key>` part.
  - It merges edits with Excalidraw's version and versionNonce rules.
  - It loads the scene from another person in the room. If nobody else is there, it loads the board's saved copy instead.
- `scene.ts` builds and edits elements in the format excalidraw.com stores, and lists them for the agent.
- `render.ts` draws the board as an ImageMagick MVG file and turns it into a PNG.
- `index.ts` registers the commands and tools. It also checks edits for `@amp` mentions, remembers which mentions it has answered, and rejoins boards after a reload.
- `skills/board/SKILL.md` tells the agent how to work on a board.

## Security

- **Who sees the board:** the room key never leaves your machine except to excalidraw.com's own servers, just like in the web app. The plugin stores each thread's link in its local cache directory so that it can rejoin after a reload.
- **Who can start turns:** anyone with the board link can start a turn in the thread with an `@amp` mention. The plugin tells the agent to treat board text as requests from a board collaborator, not from the thread's owner. Even so, share the link only with people you would let prompt the thread.
- **When the machine is asleep:** while the machine running Amp is asleep, the plugin is not connected to the board. When it wakes, it answers the mentions written while it was away.

## Limitations

- The rendered image uses clean shapes and system fonts, not Excalidraw's hand-drawn style. Image elements show as a placeholder box.
- It works only with excalidraw.com rooms, not self-hosted Excalidraw.

## License

[MIT](LICENSE)

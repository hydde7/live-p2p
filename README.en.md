<p align="center">
  <a href="https://livep2p.hydde.dev/">
    <img src="docs/en/banner.svg" alt="live-p2p: share a tab or a game with your friends, straight from PC to PC, over your LAN or VPN" width="100%">
  </a>
</p>

<p align="center">
  <b>Stream a tab or a game to your friends, straight from PC to PC.</b><br>
  No video server, no sign-up and nothing to install.
</p>

<p align="center">
  <a href="https://livep2p.hydde.dev/"><img alt="Open livep2p.hydde.dev" src="https://img.shields.io/badge/open-livep2p.hydde.dev-a970ff?style=for-the-badge&labelColor=0b0c0f"></a>
  <img alt="Direct WebRTC" src="https://img.shields.io/badge/WebRTC-direct-a970ff?style=for-the-badge&logo=webrtc&logoColor=a970ff&labelColor=0b0c0f">
  <img alt="Up to 32 people per room" src="https://img.shields.io/badge/room-up%20to%2032%20people-f3f4f6?style=for-the-badge&labelColor=0b0c0f">
  <a href="LICENSE"><img alt="Apache 2.0 license" src="https://img.shields.io/badge/license-Apache%202.0-f3f4f6?style=for-the-badge&labelColor=0b0c0f"></a>
</p>

<p align="center">
  <a href="https://livep2p.hydde.dev/"><b>Open the site</b></a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#usage">Usage</a> ·
  <a href="#development">Development</a> ·
  <a href="#contributing">Contributing</a> ·
  <a href="README.md">Português</a>
</p>

---

<table>
  <tr>
    <td width="33%" valign="top">
      <b>🔒 Straight between PCs</b><br>
      Video, voice and chat travel over your LAN or VPN and never go through a server.
    </td>
    <td width="33%" valign="top">
      <b>👥 Up to 32 people</b><br>
      Viewers relay the video to each other, so the host is never overloaded.
    </td>
    <td width="33%" valign="top">
      <b>🎮 Tab or game</b><br>
      Share a tab with its audio or a game window, from 480p to 1080p.
    </td>
  </tr>
  <tr>
    <td width="33%" valign="top">
      <b>🎙️ Voice and chat</b><br>
      Talk to the room without opening another app.
    </td>
    <td width="33%" valign="top">
      <b>📡 Rooms on your network</b><br>
      The list shows the rooms open on your network, no link needed.
    </td>
    <td width="33%" valign="top">
      <b>✨ No sign-up</b><br>
      Open the site, pick a nickname and join.
    </td>
  </tr>
</table>

> [!NOTE]
> The app's interface is in Brazilian Portuguese.

## How it works

<p align="center">
  <img src="docs/en/how-it-works.svg" alt="Browsers meet through public servers, then exchange video, voice and chat directly over the LAN or VPN" width="100%">
</p>

1. **Meet.** Browsers exchange a short encrypted message through public [Nostr](https://nostr.com/) relays, only to find out how to connect.
2. **Verify.** Before sending any data, each side checks that the connection goes through the LAN or the VPN. If the path leaves through the internet, the connection is blocked.
3. **Stream.** The host sends the video to a few friends, who relay it to the others.

### Why it is safe

<p align="center">
  <img src="docs/en/p2p-vs-server.svg" alt="In regular streaming the video goes through another company's server; with live-p2p it goes straight and stays on your network" width="100%">
</p>

| What | Where it goes | Who sees it |
| --- | --- | --- |
| Video, voice and chat | Straight between PCs, over the LAN or VPN | Only the people in the room |
| Meeting message | Public Nostr relays | Nobody can read it: it is encrypted |
| Room password | In the link, after the `#` | No server: browsers never send that part |

- **No video server.** Connections are created without STUN or TURN. If the only path is through the internet, the connection does not open.
- **Everything encrypted.** WebRTC encrypts everything between PCs with DTLS. The meeting message uses AES-256-GCM.
- **Microphone off.** The permission only lets the browser reveal your local network address. Voice turns on only when you click **Ligar a voz** (Turn on voice).

## Usage

<p align="center">
  <img src="docs/en/how-to-use.svg" alt="Three steps: allow the microphone, create a room and invite your friends" width="100%">
</p>

1. Open **[livep2p.hydde.dev](https://livep2p.hydde.dev/)**, pick a nickname and click **Permitir microfone** (Allow microphone).
2. **To stream:** click **Criar sala** (Create room), then **Compartilhar aba ou janela** (Share tab or window). For a tab, check **Compartilhar áudio da aba** (Share tab audio).
3. **To watch:** pick the room from the list or paste the link in **Entrar com convite** (Join with invite).

<details>
<summary><b>Not on the same Wi-Fi?</b></summary>
<br>

Install [Radmin VPN](https://www.radmin-vpn.com/) or [Hamachi](https://vpn.net/) and join the same network. The site's help explains each step.

</details>

### Browsers

| Browser | Stream | Watch |
| --- | :---: | :---: |
| Chrome (Windows) | ✅ | ✅ |
| Opera GX (Windows) | ✅ | ✅ |
| Firefox | ⚠️ video only, no audio | ✅ |
| Safari (Mac) | ❌ | ✅ |
| iPhone (iOS 17.1 or newer) | ❌ | ✅ |
| Android (Chrome) | ❌ | ✅ |

Mobile browsers cannot share the screen, so phones can only watch.

## Development

Requires the Node.js version in [`.node-version`](.node-version).

```sh
npm ci
npm run dev       # local server
npm run build     # type-checks and builds dist/
npm run preview   # serves the build
```

To test between two machines, serve the page over HTTPS.

### Project structure

```text
src/
├── contracts.ts   types, limits and protocol
├── net/           WebRTC, route verification and invites
├── discovery/     finding rooms on the network
├── session/       the room: ties network, media and host together
├── host/          host election
├── tree/          tree distribution of the video
├── media/         capture, encoding and playback
├── sync/          clock synchronization
├── social/        chat and voice
├── ui/            interface
└── styles/        styles
```

<details>
<summary><b>Deploying your own copy</b></summary>
<br>

The [workflow](.github/workflows/pages.yml) builds every PR to `master` and publishes `dist/` to Cloudflare Pages when a commit lands on `master`.

In the repository, set the `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` secrets and the `CLOUDFLARE_PAGES_PROJECT` variable with the Pages project name. The Pages production branch must be `master`.

</details>

## Contributing

Contributions are welcome: bug reports, ideas and pull requests.

### Reporting a bug

Open an [issue](https://github.com/hydde7/live-p2p/issues) with:

- the browser and operating system of the person streaming and of the viewer;
- the network used (same Wi-Fi, Radmin or Hamachi);
- the message the site showed and the steps to reproduce it.

### Reporting a security issue

Do not open a public issue. Use GitHub's [private vulnerability reporting](https://github.com/hydde7/live-p2p/security/advisories/new).

### Submitting a pull request

1. For large changes, open an issue first to discuss the idea.
2. Fork the repository and create a branch from `master`.
3. Follow the existing code style and avoid new dependencies unless discussed first.
4. Run `npm run build` before opening the PR. It must pass without errors.
5. Write commit messages as `(type): Description`, in English, for example `(fix): Retry relay connection`.
6. In the PR, describe what changed and how you tested it, including browsers and network type.

| Type | When to use |
| --- | --- |
| `feat` | New feature |
| `fix` | Bug fix |
| `docs` | Documentation |
| `build` | Build and site configuration |
| `ci` | GitHub Actions workflows |
| `chore` | Maintenance, versions and dependencies |

By contributing, you agree that your contribution is licensed under the Apache License 2.0.

## License

Open source under the [Apache License 2.0](LICENSE). The fonts have [their own licenses](public/fonts/) (SIL Open Font License).

---

<p align="center">
  <sub>Made for watching together with friends, with nobody in between.</sub>
</p>

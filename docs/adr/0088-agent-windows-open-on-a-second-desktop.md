# ADR 0088: Agent windows open on a second Windows desktop

Status: accepted (2027-01-01)

## Context

An agent that builds an app or a game runs it to check its work. On Windows the
new window opens in front of the user, takes keyboard focus and ends another
program's exclusive fullscreen. Asking each agent, or each project script, to run
headless does not fix this: it has to be repeated everywhere, and a headless run
is not what the user ships. The agent still needs to see the real window, drawn by
the real graphics driver.

Windows can hold several desktop objects in one session. Only one receives input
and reaches the screen. A process starts on the desktop named in its
`STARTUPINFO`, and its children inherit it.

## Decision

When **Keep agent windows in the background** is on, Buildmesh starts each agent
on a desktop named `BuildmeshAgents`. Everything the agent starts inherits it, so
no project, script or harness has to cooperate.

- **One shared desktop, kept for the life of the process.** It starts no shell and
  no extra process.
- **The agent, not the app, is the unit.** Build, Run and Terminal panes and plain
  terminal nodes are started by the user, who wants to see the result. They stay
  on the user's desktop.
- **Agents look through Buildmesh.** The agent gets `BUILDMESH_WINDOWS_URL`. It
  lists the node's windows and returns a PNG of each. Capture is `PrintWindow` with
  `PW_RENDERFULLCONTENT` from a thread attached to the agent desktop.
- **A node sees only its own windows.** The URL carries a per-node token, answers
  only loopback, and returns windows whose process is in that node's Job Object.
- **Off by default, offered when it matters.** The node offers the setting the first
  time an agent's window takes focus. It stays off until then because some apps cannot
  be captured on the hidden desktop.
- **The user's browser stays the user's.** A web page an agent opens in the default
  browser would otherwise be lost on the hidden desktop, or hold the user's profile
  there. Buildmesh ends that browser process and offers the page on the node. It does
  not open the page itself, because that would take focus. Browsers started with their
  own profile, or headless, are left alone.
- **The setting owns the default terminal while it is on.** Windows Terminal shows
  every new console on the user's desktop. Buildmesh selects Windows Console Host, says
  so where the setting is offered, and restores the earlier choice afterwards.
- **Agents are told at launch** where the harness has an additive way to do it.
- **It is not a security boundary.** If the desktop cannot be created, the agent
  starts on the user's desktop and the log says so.

## Evidence

Measured on GitHub's Windows Server 2022 and 2025 runners, which have no GPU and
draw Direct3D in software. Each test window asked for the foreground repeatedly.

| Window on the second desktop | User's foreground lost | Capture |
|---|---|---|
| GDI, OpenGL, Direct3D 11 flip model | 0 of 50 samples | correct |
| Direct3D 11 asking for exclusive fullscreen | 0 of 50 | correct; fullscreen refused with `DXGI_ERROR_NOT_CURRENTLY_AVAILABLE` |
| Chrome with `--disable-features=CalculateNativeWinOcclusion` | not sampled | correct |
| Headed Chrome driven by Playwright | not sampled | Playwright's own screenshot and click work; 66 frames a second, as on the user's desktop |
| WebView2 app, not elevated, with the same flag from the environment | not sampled | correct, also when the app passes its own `--disable-features` |
| WebView2 app, elevated | not sampled | the app fails with `0x80070578`: its browser process starts on the user's desktop |
| Chrome with default flags | 0 of 50 | blank: it stops painting when hidden |
| Direct3D 9, Direct3D 11 blt model | 0 of 50 (blt model) | blank: Windows does not present the frame |

The same windows on the user's desktop took the foreground in 49 or 50 of 50
samples. Capture on a physical GPU has not been measured.

## Alternatives

- **A virtual machine or Windows Sandbox.** It isolates fully, but reserves
  gigabytes of memory and puts a virtual GPU between the game and the driver.
- **A virtual display driver.** Windows still open on the user's desktop and still
  take focus. It also needs a signed driver.
- **Moving or minimizing windows after they open.** The window takes focus first,
  so fullscreen programs are already interrupted.
- **Windows.Graphics.Capture.** It refused every window on the second desktop with
  `E_INVALIDARG`.

## Consequences

- `SendInput` and screen capture do not work on a desktop that is not receiving
  input. Window messages do, and so does in-app automation such as Playwright.
- When Windows Terminal is the default terminal, Windows hands it every new console,
  so `start cmd` from a hidden agent appears on the user's desktop. With Windows
  Console Host as the default, the same command stays hidden (measured).
- A browser profile belongs to one desktop at a time. While an agent's Chrome holds
  the user's own profile on the hidden desktop, the user's Chrome exits without a
  window (measured, exit code 21). Ending the process as it starts prevents this
  when the agent opens a page: the user's Chrome still opened normally afterwards
  (measured). A browser started on the user's profile without a page is left running,
  because there is nothing to hand over, and the trap remains for it.
- Buildmesh adds the keep-painting flag to `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS`, so
  WebView2 apps need no change. An existing `--disable-features` there is left alone,
  because a second one would replace it.
- Pages opened through `start`, `Start-Process`, `rundll32`, Python and Node were all
  caught with Edge as the default browser, as were direct Chrome, Edge and Firefox
  starts (measured). `explorer <url>` opened a folder window instead on the runner.
- A command that waits for the browser it started sees it exit at once, with code 0.
- Apps started by a Windows broker rather than by the agent, such as Store apps,
  are not covered. Nor are Linux GUI apps that WSLg shows.
  Windows apps that a WSL agent starts through interop have not been tested.
- The agent's terminal uses the ConPTY launch in `sandbox/conpty.rs` instead of
  `portable-pty`, which cannot name a desktop.
- macOS and Linux have no equivalent here. The setting is hidden there.

# Vision

- hwio turns the hardware of any device its owner has into live feeds and controls that any tool can use.
  - Devices: phones, tablets, computers, DSLRs, smart-home hubs.
  - Hardware: cameras, mics, screens, speakers, sensors, motors.
- It is a building block for other people's tools and apps.
- This is the end state; [roadmap.md](roadmap.md) lists what is missing from it.

## Principles

### Reach

- Whatever the hardware can do, hwio exposes; only the hardware sets limits.
- Any stream that can be obtained can be a feed.
- A gap between two devices is their hardware or a maker's lock, never unfinished work.
- Everything a device reports is a signal: its sensors, temperatures, battery, load, network and its feeds' health.
  - One list of signals serves the sensors feed, `status`, `watch` and rules alike.
  - One vocabulary on every device: the same part has the same name, lowercase with dashes, and the same words for its states.
  - Words come from a standard where one exists (`thermal`: the W3C Compute Pressure states); a platform's own stay at `.native`.

### Engine

- Knows no app: `hwio obs` reads the same address as any other program.
- Splits what the hardware can split: each lens, each screen and each app's sound is a feed of its own.
- Never arranges or mixes feeds: layout, scenes and sound levels belong to the app that reads them.
- Ships signals and knobs; presets, rules and defaults live in config.
- Live first: recording, history and dashboards are built on top.
- Verbs, JSON and raw streams compose with Unix tools.

### Setup

- Nothing is installed by hand on a device: hwio puts its code there, keeps it current and removes it.
- Device plugged in -> it shows up by name, with nothing to open on it.
- Everyday use needs no flags: presets and the menu cover it; flags and config cover the rest.
- A permission only a person can give is asked for once, all together, and `status` names what is missing.

### Platforms

- macOS, Linux and Windows, on Intel and Arm. What only one can do is an extra, never the only way.

### Trust

- No cloud and no account. A device whose maker demands one gets in through a plug-in.
- No default names an owner's path, host or device.
- Config can run commands, so hwio never writes it and nothing on a network can.

### Quality

- A feed keeps delivering some picture through sleep, reboots and Wi-Fi drops.
- By default quality drops only when the stream can't hold it; the owner's rules can lower it for any other reason.
- Each device runs at what it was itself measured to hold, not at the weakest one's limits.
- Every built-in limit or pace states its measurement, and config can set any other.

## Archetypes

- Reference cases to judge a design by; none gets special-case code.
- Each is a built-in preset, editable in config and overridable per device.

| Archetype                | What differs                                                                             | Prefers               |
| ------------------------ | ---------------------------------------------------------------------------------------- | --------------------- |
| Streamer                 | Best camera, 1080p60, lowest lag, audio in sync; often a daily driver lent for a session | Quality, then latency |
| Home security            | Old phones on chargers, always on, recorded, alerts                                      | Durable above all     |
| Time lapse               | One frame every few seconds for hours or days                                            | Durable, low power    |
| Montage or multi-cam art | Many phones at once, composed together                                                   | Sync across phones    |
| Photography              | Full-sensor stills, exposure control                                                     | Quality               |
| Baby or pet monitor      | Audio matters most, low light                                                            | Durable               |
| Quick check              | One look from a script or a launcher                                                     | Latency               |
| Video call webcam        | Any app that takes a webcam                                                              | Latency, then quality |

- Goals conflict -> the chosen preset decides, not the engine.
- No preset -> best quality held, lowered only when the feed would otherwise fail.

## Design

### Devices

- A device is a name, how to reach it, and which one it is.
- An address names the standard a device speaks, never the program hwio reaches it with: `adb:`, `ptp:`, `rtsp:`.
  - The program behind it runs in its own process and can be replaced.
- A computer goes by its own network name, the same from any other computer; `local` is the one you're on.
  - How to reach it is the owner's command, such as `ssh studio-mac hwio`: a VPN's names work in it like any other.
- The list comes from three sources: this computer and what is plugged in, config, and the owner's own command.
- Every permanent ID a device tells is kept; one match identifies it again, by any way in.
  - Permanent: serial, MAC, Bluetooth or Zigbee address, a network camera's ONVIF ID, a console's own ID.
  - Never an ID: IP address, hostname, name. They say where a device is, not which one.
  - No ID, or two devices showing the same one -> known by its port, and `status` says so.
- Several ways in make one device, so an entry's address can be a list: `["ptp:0123", "<capture card>"]`.
  - hwio picks the best way per feed and per setting (DSLR: picture by HDMI, focus and photos by USB).
  - A way in that tells no ID, as HDMI does, is paired once by the owner; one way failing leaves the others.

### Extending

- Driver: one module per way to reach a device. It lists what the device has, streams it and sets it.
- Plug-in: any program, in any language, that answers hwio's own verbs. Another computer's hwio is one.
- A plain address or a command that prints video is a feed, with nothing to write.

### Feeds

- A feed is a device and one of its streams: a lens, the mic, the screen, an app's sound, the sensors.
- Each feed says what it carries (video, sound, readings, depth), so an app takes the kinds it knows.
- It is read as raw MPEG-TS (`cat`), one frame (`snap`) or status events as JSON lines (`watch --json`).
- Each session has one address: a page of every feed, each feed's stream, and the CLI's verbs.
  - It answers any program on this computer, no website and no other machine; those come in over SSH.
- Every feed reports its latency from lens to computer, as each device's clock is mapped onto the computer's.
- Sync `aligned` plays every feed at one shared delay, within a frame; `fastest` shows each frame once decoded.
- Failover is opt-in per feed: a dead feed's readers get its first live backup, labeled, until it returns.

### Quality and rules

- Quality has one grammar everywhere: `auto`, a preset name, or an exact rung such as `1080p60@10M`.
  - Anything but `auto` is pinned: held exactly, and reported when the device can't keep up.
  - `auto` lowers bitrate first, then fps, then size, without a gap in the feed.

### Rules

- A rule is a condition on any signals, and the options that hold while it is true.
  - `{ "when": { "battery": "<20", "plugged": false }, "for": 30, "until": [{ "battery": ">25" }, { "plugged": true }], "preset": "saver" }`
  - Options are a preset's name, or the same options and camera settings a preset can hold, written in place.
- Conditions in one `when` all hold; a list means any of them.
  - A test is a value, a comparison (`"<20"`, `">=serious"`), a range with its ends as `--fps` writes it (`"20..25"`), or any after `!` for not.
  - Numbers, clock times and words with an order compare; a range whose floor is past its ceiling wraps (`"22:00..06:00"`).
  - The time, the weekday and the device are signals like the rest. Another device's signal is named by its address: `"porch:light": "<10"`.
  - A name that heads one reading means it (`fan`: `fan.1`); one that heads several must name one.
- A missing signal is unknown, and so is its `!`: unknown never starts a rule and never ends one.
- `for` is the seconds the condition must last first; `until` is what ends it, when not the condition's own end.
- A running `hwio up` holds the rules for each device with a feed, and reads only the signals they name, each `every` seconds.
  - A rule that starts or ends restarts only the pictures whose options it changes; sound keeps going.
  - `hwio rules` says which are true now and why; `ls` lists those that hold; `watch` tells each start and end.
- A value computed from several signals (a ratio, a count across devices, the hottest of many) is a signal the owner defines once, in CEL, and tests like any other.
  - `"signals": { "hot": "max(temperature.map(k, temperature[k]))", "low": "battery < 20 && !plugged" }`: a reading of every device, in its sensors feed too.
  - A reading is a variable by its name; `devices["porch"].light` is another device's, and `devices` holds every one, to count across.
  - `previous` is what it read the pass before, and its own value then: a rate from a counter, a threshold that differs going up and coming down.
  - Only the readings a signal names are read, and only while something asks for the signal.
- Several rules hold at once -> the later one wins, option by option. A flag typed by hand beats every rule.
- A signal hwio lacks comes from the owner's own command, which prints JSON lines: sums, trends, the weather.
- An action other than an option is a script's: `hwio watch --json` tells it each rule's start and end.

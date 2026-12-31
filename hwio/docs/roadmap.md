# Roadmap

What [vision.md](vision.md) describes and hwio doesn't do yet. An item leaves when it ships.

## Next

- **The computer's own sound, the rest:** macOS gives each app a feed of its own, Linux the whole mix.
  - Windows: loopback capture, by process. Linux: PipeWire, by app.
  - One browser tab is out of the system's reach: it takes a browser extension.
- **Real-world time:** every frame and sample dated in UTC, with how far off that can be, as readings are.
  - Each device's clock is already mapped onto this computer's, which `hwio time` checks against time servers.
- **Every reading a device gives**, without admin rights where the system allows.
  - The `sensors` feed at the session's address and in `status`, `watch` and rules, which read a phone's health apart.
  - Computers: Windows' sensors; network and disk traffic, disk health, room on every disk; power by part, the GPU's use.
  - A Mac's earbuds by bud and case, as it reads them.
  - A Mac's keyboard light. Linux: its lid, screen, Wi-Fi, light and motion, and the batteries of what is joined to it.
  - Phones: throttling by part, battery health and cycles, signal strength, location.
  - What is joined over Bluetooth and reports of itself: heart rate from a strap or watch, the battery where it tells one.
  - Earbuds told apart exactly when more than one pair is near, by the key their maker's devices hold.
- **Capture cards:** one no device claims is itself a device, showing whatever is plugged into it.
- **DSLRs over USB** (`ptp:<serial>`): live picture, focus, ISO, shutter, aperture, full-size photos.
  - libgphoto2 (LGPL) is the program behind it; on Windows it comes from MSYS2.
  - Later perhaps a program of our own in its place: Rust, no install on any system, learning from libgphoto2.
  - HDMI through a capture card gives the cleaner picture, USB the controls. USB doesn't carry the camera's mic.
  - Always on, on wall power. A Canon SL3 ends live view after 30 min whatever auto power off says (manual, p. 183).
  - To test: gphoto2's keep-awake ping; restarting live view by USB while HDMI has the picture; heat over hours.
- **Rules** and the quality grammar, with how often each signal is read as an option.
  - `hwio status` says which rule holds and why, so a rule can be checked before it is trusted.

## Devices

- **This computer:** a Wayland desktop's screen; camera settings through `set`.
  - `status` should name each permission macOS still withholds.
  - macOS gives a screen to one capturing program at a time; the newer ScreenCaptureKit may lift that.
- **Another computer**
  - hwio puts itself there, as it does on a phone, and asks for every permission at once.
  - Its extra cameras on the page and in OBS; `set` for its cameras; the phones plugged into it.
  - Windows gives no screen over SSH: a `hwio up` on its desktop would have to serve it.
- **iPhone and iPad:** everything Android gives, plus several lenses at once, LiDAR and the barometer
  - Takes hwio's own app: Apple gives LiDAR and the rest to nothing else. hwio signs, installs and renews it.
  - Free Apple account: the app lasts 7 days, renewed daily by the computer taking the feed; `status` counts down.
    - isideload (Rust, MIT) and xtool (MIT) sign in and renew without a Mac, by undocumented calls.
  - $99 a year: the app lasts a year. The app is the same either way, so paying is a switch, not a rewrite.
  - The app films only while open on an unlocked screen. The device's own screen comes by cable.
  - Without the app: Continuity Camera (Mac only, phone locked), or a page in Safari (one lens).
  - Left running for good: Single App Mode reopens the app after a restart; setting it up wipes the device once.
- **Raspberry Pi:** its camera module and hardware encoder need drivers of their own.
- **GoPro:** the maker's open API (MIT), by USB or Wi-Fi, HERO9 and later.
- **Security and smart-home cameras:** RTSP and ONVIF directly; go2rtc as a plug-in for kinds with their own protocol.
  - Eufy: the local stream on models that have one, else a plug-in that signs in to Eufy's cloud.
- **Anything with a browser:** a page hwio serves gives one lens, the mic and motion, for a guest's phone.
- **Smart-home sensors:** door, motion and temperature, read locally or through a hub.
- **Other Android makers:** only Pixels have been run, the oldest a 4 XL on Android 13.
- One spelling for every address, and permanent IDs kept per device.

## Webcam for calls

- Any feed as a camera in Zoom, Teams or Meet, as easy as Continuity Camera: there by itself, the phone locked.
- Linux: v4l2loopback. Windows 11: the system's own virtual camera call.
- Mac: a virtual camera of our own takes Apple's $99 membership; without it, OBS's can be fed with OBS closed.
- Extras as knobs: follow the face, blur the background, light the face, show the desk.
- The mic as a microphone in the same apps.

## Sensors and outputs

- A phone's sensor readings carried in each camera's MPEG-TS, where players skip them, to stay in step with the picture.
- Every Pixel tested has accelerometer, gyro, compass, barometer, light, proximity, gravity, rotation and steps.
- Per frame: exposure, ISO, zoom, the lens in use, brightness.
- Location, infrared, vibration, torch and NFC, as far as each opens without an app.
- A MacBook's motion sensor answers admins only.
- UWB, Bluetooth and Wi-Fi scans; the speaker and screen as outputs (tally light, two-way audio).

## Screen and input

What scrcpy does and hwio doesn't.

- Screen off while streaming, or kept awake, with every setting put back even after a crash or an unplug.
- Touch, keys and text; then a virtual keyboard, mouse and gamepad.
- Extra virtual screens, and an app opened on one.
- Clipboard, both ways.

## Camera

- Stills: full-sensor photos, RAW, Ultra HDR. `snap` returns a video frame.
- Video above 12 MP: Android lists those sizes separately.
- Slow shutter: exposure stops at the frame rate; hwio should lower the rate and say so.
- Codecs: AV1 and VP9 where the phone encodes them, if a container both ends read can carry them.
- Encoder knobs: keyframe interval, B-frames and rate mode.
- Tone curves: a flat or log profile for grading. Night and HDR modes (camera extensions).
- `set` answers once the camera has done it: the light changes 100-250 ms after the command (measured).

## Sound

- Knobs: mic source, channels, sample rate and bitrate.
- Which sound: one app's audio while the phone still plays it, calls, the mic's other modes. Stereo mics.
- Sound level as a `watch` event.
- A feed's live bitrate in `status` and `watch`: one stuck low after a bad link shows nowhere today.

## Quality and config

- `calibrate` measures what a phone holds per camera combination, and its lag against a clock on the screen.
- Frame times corrected for exposure and sensor readout: `aligned` landed four phones 29 ms apart (measured).
- Size, fps and bitrate per lens, not per phone; what hwio learned is per group of lenses and needs a rework first.
- Camera controls in config and presets: zoom, focus and the rest work only live, through `set`.
- `auto` above 1080p60 on phones that hold more; the phone's encoder budget as an option.
- Presets for photography, baby monitor, quick check and video call.
- OBS: scenes on a button from Raycast or a Stream Deck.
- OBS plugin: devices in OBS's own Add Source list, and a feed shown twice decoded once.
- 50 user stories written out, then each made easy in the CLI.
- Log levels (`-q`, `-v`) and a live stats line on a terminal.

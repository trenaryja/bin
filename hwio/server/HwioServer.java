import android.content.Context;
import android.graphics.SurfaceTexture;
import android.hardware.camera2.CameraAccessException;
import android.hardware.camera2.CameraCaptureSession;
import android.hardware.camera2.CameraCharacteristics;
import android.hardware.camera2.CameraDevice;
import android.hardware.camera2.CameraManager;
import android.hardware.camera2.CaptureRequest;
import android.hardware.camera2.CaptureResult;
import android.hardware.camera2.TotalCaptureResult;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.hardware.camera2.params.DynamicRangeProfiles;
import android.hardware.camera2.params.OutputConfiguration;
import android.hardware.camera2.params.SessionConfiguration;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.AudioTimestamp;
import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaFormat;
import android.media.MediaCodecList;
import android.media.MediaRecorder;
import android.net.LocalServerSocket;
import android.net.LocalSocket;
import android.opengl.EGL14;
import android.opengl.EGLConfig;
import android.opengl.EGLContext;
import android.opengl.EGLDisplay;
import android.opengl.EGL15;
import android.opengl.EGLExt;
import android.opengl.EGLSurface;
import android.opengl.GLES20;
import android.opengl.Matrix;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Range;
import android.util.Size;
import android.view.Surface;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.FloatBuffer;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.TreeMap;
import java.util.List;
import java.util.Set;
import java.util.TreeSet;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Streams this phone's cameras or lenses as MPEG-TS (H.264 or HEVC, {@link #mime}) on abstract sockets {@code hwio_<scid>_<stream>}, its screen likewise ({@link Screen}), and its mic and playback audio as AAC ({@link Audio}, {@link PlaybackAudio}); {@code HwioServer list} prints its cameras as one JSON line, {@code HwioServer photo} takes one photo, as does stdin {@code photo} from a camera it streams ({@link Still}).
 * - All streams are stamped on the phone's boot clock, so streams of one phone line up wherever they are muxed; stdin {@code clock <id>} reads it ({@link #clock}).
 * - Several cameras stream only from one process, opened together before any starts: two processes evict each other, and the Pixel 5a refuses a second open once the first streams (both measured).
 * - A client may drop and reconnect at any time; the cameras keep running and each new client starts at a fresh keyframe.
 * - Exit 3: the request can't work on this phone (including a screen or sound it can't provide); 6: the hardware took the request but couldn't run it (an encoder that failed, a session the camera wouldn't configure), so hwio steps it down a notch of the camera's own sizes and rates and tries again; 4: {@code orient=follow} saw a turn, or the screen turned; 1: a camera was lost at runtime, or the screen's encoder failed in a way the codec calls transient (hwio retries). Exits when stdin closes, so it never outlives its adb shell.
 */
public final class HwioServer {
  static final int EXIT_UNSUPPORTED = 3;
  static final int EXIT_TURNED = 4;
  /** Another app took a streaming camera: the next run waits until it's free, so restart at once. */
  private static final int EXIT_TAKEN = 5;
  /** The hardware couldn't run what it was asked at this size and rate: hwio steps down and retries, then climbs back once it holds ({@code SERVER.exit.overloaded} in core.ts). */
  static final int EXIT_OVERLOADED = 6;

  public static void main(String[] args) throws Exception {
    // What a killed run left in the phone's settings; one file looked for where there is nothing.
    new Sensors.Throttle().restore();
    if (args.length == 1 && args[0].equals("list")) {
      Looper.prepareMainLooper();
      applyWorkarounds();
      System.out.println(list(cameraManager()));
      System.exit(0);
    }
    // Each run's id, second, is for the phone's crash log alone: `abortCause` in phoneServer.ts finds the run by it.
    if (args.length >= 6 && args[0].equals(Sensors.NAME)) {
      watchStdin();
      Looper.prepareMainLooper();
      applyWorkarounds();
      Map<String, String> kinds = new HashMap<>();
      for (int i = 6; i < args.length; i++) kinds.put(args[i].substring(0, args[i].indexOf('=')), args[i].substring(args[i].indexOf('=') + 1));
      Sensors.run(Long.parseLong(args[2]), args[3].equals("once"), args[4], args[5].equals("lift"), kinds);
    }
    if (args.length == 6 && args[0].equals(Still.NAME)) {
      // Stdout carries the photo alone: what the shims print goes with the errors.
      System.setOut(System.err);
      watchStdin();
      Looper.prepareMainLooper();
      applyWorkarounds();
      Still.run(args, new java.io.FileOutputStream(java.io.FileDescriptor.out));
    }
    String usage = "usage: HwioServer <scid> size=<W>x<H> fps=<n> bitrate=<n|0> orient=<auto|follow|0|90|180|270> [relay=<auto|on|off>] [codec=<auto|h264|hevc>] [dynamic-range=<sdr|auto|hlg|hdr10|hdr10+>] [held=<stream>:<W>x<H>@<fps>[:starting],...] <stream>...";
    if (args.length < 2) fail(EXIT_UNSUPPORTED, usage);
    String scid = args[0];
    Map<String, String> options = new HashMap<>();
    List<String> streams = new ArrayList<>();
    for (String arg : Arrays.asList(args).subList(1, args.length)) {
      int cut = arg.indexOf('=');
      if (cut > 0) options.put(arg.substring(0, cut), arg.substring(cut + 1));
      else streams.add(arg);
    }
    for (String key : new String[] {"size", "fps", "bitrate", "orient"})
      if (!options.containsKey(key)) fail(EXIT_UNSUPPORTED, "missing " + key + "=; " + usage);
    String[] bound = options.get("size").split("x");
    // Camera outputs are landscape; the bound applies to the long and short side, whichever way the picture ends up.
    int maxLong = Math.max(Integer.parseInt(bound[0]), Integer.parseInt(bound[1]));
    int maxShort = Math.min(Integer.parseInt(bound[0]), Integer.parseInt(bound[1]));
    int maxFps = Integer.parseInt(options.get("fps"));
    int bitrate = Integer.parseInt(options.get("bitrate"));
    String orient = options.get("orient");
    String relay = options.getOrDefault("relay", "auto");
    String codecName = options.getOrDefault("codec", "auto");
    if (!Arrays.asList("auto", "h264", "hevc").contains(codecName)) fail(EXIT_UNSUPPORTED, "codec is auto, h264 or hevc, not " + codecName + "; " + usage);
    if (codecName.equals("hevc") || codecName.equals("auto") && hasEncoder(MediaFormat.MIMETYPE_VIDEO_HEVC, true)) mime = MediaFormat.MIMETYPE_VIDEO_HEVC;
    dynamicRangeAsked = options.getOrDefault("dynamic-range", "sdr");
    if (!dynamicRangeAsked.equals("auto") && DynamicRange.named(dynamicRangeAsked) == null)
      fail(EXIT_UNSUPPORTED, "dynamic-range is sdr, auto, hlg, hdr10 or hdr10+, not " + dynamicRangeAsked + "; " + usage);
    if (!Arrays.asList("auto", "on", "off").contains(relay)) fail(EXIT_UNSUPPORTED, "relay is auto, on or off, not " + relay + "; " + usage);
    List<Held> held = Held.parse(options.getOrDefault("held", ""), usage);
    boolean withMic = streams.remove("mic");
    boolean withScreen = streams.remove(Screen.NAME);
    boolean withPlayback = streams.remove(PlaybackAudio.NAME);

    watchStdin();
    // Any thread's crash exits with its cause on stderr, which hwio shows, rather than a bare "Killed".
    Thread.setDefaultUncaughtExceptionHandler((thread, error) -> fail(1, thread.getName().startsWith("drain-")
        ? thread.getName().substring(6) + " encoder failed (" + error + "); a lower --fps or --size may hold"
        : thread.getName() + " crashed: " + error));
    Looper.prepareMainLooper();
    applyWorkarounds();
    // VOICE_RECOGNITION skips the noise suppression and gain control MIC runs (Android's CDD keeps it unprocessed), and with them their delay: sound to OBS fell 0.30 -> 0.17 s on a Pixel 10 Pro XL and 0.16 -> 0.12 s on a Pixel 4 XL (beeps, against the Mac's own mic), ~8 dB quieter. CAMCORDER measured 312 ms from ADC to read on the 10.
    if (withMic) new Audio(scid, "mic", MediaRecorder.AudioSource.VOICE_RECOGNITION, 1).start();
    if (withPlayback) PlaybackAudio.start(scid);
    if (withScreen) Screen.start(scid, maxLong, maxShort, maxFps, bitrate, held);
    if (streams.isEmpty()) {
      System.out.println("ready");
      System.out.flush();
      Looper.loop();
    }
    CameraManager manager = cameraManager();
    HandlerThread thread = new HandlerThread("hwio");
    thread.start();
    Handler handler = new Handler(thread.getLooper());
    Orientation orientation = new Orientation(handler, orient);

    List<Lens> lenses = lenses(manager);
    // The camera service lists nothing while it restarts after a camera crashed (error 4): a loss to retry, not a missing lens.
    if (lenses.isEmpty()) fail(1, "the camera service is restarting (it lists no cameras); retrying");
    Map<String, Device> devices = new LinkedHashMap<>();
    List<Output> outputs = new ArrayList<>();
    for (String name : streams) {
      Lens lens = named(lenses, name);
      Device device = devices.get(lens.id);
      if (device == null) devices.put(lens.id, device = new Device(manager, lens.id, relay));
      Output output = new Output(name, lens, device, scid);
      device.outputs.add(output);
      outputs.add(output);
    }
    checkConcurrent(manager, devices.keySet());
    // Cameras streaming together are only guaranteed 1440p (getConcurrentCameraIds), but many do more: each asks for its full size, and a session the camera won't configure exits overloaded, for hwio to step down.
    for (Output output : outputs) output.chooseSizes(manager, maxLong, maxShort);
    for (Device device : devices.values()) device.chooseRates(maxFps);
    int rotation = orientation.initial();
    for (Output output : outputs) output.turn(rotation);
    fitEncoder(outputs, held);
    for (Output output : outputs) output.prepare(bitrate);

    CountDownLatch opened = new CountDownLatch(devices.size());
    for (Device device : devices.values()) device.open(manager, handler, opened);
    // A camera another app holds opens once that app lets go, however long that takes.
    while (!opened.await(10, TimeUnit.SECONDS))
      if (devices.values().stream().noneMatch(device -> device.waiting)) fail(1, "cameras did not open within 10 s");
    CountDownLatch streaming = new CountDownLatch(devices.size());
    for (Device device : devices.values()) device.stream(handler, streaming);
    if (!streaming.await(10, TimeUnit.SECONDS)) fail(1, "cameras did not start streaming within 10 s");
    control = line -> handler.post(() -> command(line, outputs));
    System.out.println("ready");
    System.out.flush();
    orientation.follow(rotation);
    Looper.loop();
  }


  /**
   * An opt-in budget for the phone's hardware encoder ({@code HWIO_MAX_LOAD}), off by default: streams step down until the sum of each one's rate over the rate the vendor's table (media_codecs_performance.xml) says the encoder sustains at its size stays within it.
   * - Off, since the table undersells the hardware: it held a Pixel 10 Pro XL's 4K request to 2688x1512, where it and the Pixel 4 XL, 5a and 7 Pro each streamed 3840x2160 at a full 30 fps (measured).
   * - What a phone really holds is measured instead: a feed that arrives short steps down on the Mac, and an encoder that fails exits {@link #EXIT_OVERLOADED}.
   */
  static final double MAX_LOAD =
      System.getenv("HWIO_MAX_LOAD") != null ? Double.parseDouble(System.getenv("HWIO_MAX_LOAD")) : Double.POSITIVE_INFINITY;

  /** The format every picture stream is encoded in, {@code codec=}: H.264 ({@code h264}) or HEVC ({@code hevc}); {@code auto}, the default, is HEVC where the phone encodes it in hardware. */
  static volatile String mime = MediaFormat.MIMETYPE_VIDEO_AVC;

  /** The dynamic range every camera is asked to stream in, {@code dynamic-range=}: {@code sdr} (8-bit), a 10-bit profile by name, or {@code auto}, the first of {@link DynamicRange#TEN_BIT} the camera and encoder carry, else standard. */
  static volatile String dynamicRangeAsked = "sdr";

  /** A camera dynamic-range profile ({@code DynamicRangeProfiles}) as hwio carries it: the HEVC profile and transfer the encoder marks it with, and the GL colorspace (and the EGL extension that offers it) a relay writes it in. */
  static final class DynamicRange {
    static final DynamicRange STANDARD = new DynamicRange("sdr", DynamicRangeProfiles.STANDARD, 0, 0, 0, null);
    /** The 10-bit profiles, best for a live feed first: HLG reads as a plain picture on an SDR screen too, where PQ (HDR10) looks dark and flat unless tone-mapped. EGL colorspace values from Khronos' EGL_EXT_gl_colorspace_bt2020_hlg and _pq, which the SDK doesn't name. */
    static final DynamicRange[] TEN_BIT = {
      new DynamicRange("hlg", DynamicRangeProfiles.HLG10, MediaCodecInfo.CodecProfileLevel.HEVCProfileMain10, MediaFormat.COLOR_TRANSFER_HLG, 0x3540, "EGL_EXT_gl_colorspace_bt2020_hlg"),
      new DynamicRange("hdr10", DynamicRangeProfiles.HDR10, MediaCodecInfo.CodecProfileLevel.HEVCProfileMain10HDR10, MediaFormat.COLOR_TRANSFER_ST2084, 0x3340, "EGL_EXT_gl_colorspace_bt2020_pq"),
      new DynamicRange("hdr10+", DynamicRangeProfiles.HDR10_PLUS, MediaCodecInfo.CodecProfileLevel.HEVCProfileMain10HDR10Plus, MediaFormat.COLOR_TRANSFER_ST2084, 0x3340, "EGL_EXT_gl_colorspace_bt2020_pq"),
    };
    final String name;
    final long profile;
    final int hevcProfile;
    final int transfer;
    final int eglColorspace;
    final String eglExtension;

    private DynamicRange(String name, long profile, int hevcProfile, int transfer, int eglColorspace, String eglExtension) {
      this.name = name;
      this.profile = profile;
      this.hevcProfile = hevcProfile;
      this.transfer = transfer;
      this.eglColorspace = eglColorspace;
      this.eglExtension = eglExtension;
    }

    /** The range hwio spells {@code name} (the industry's names: sdr, hlg, hdr10, hdr10+); null for any other. */
    static DynamicRange named(String name) {
      if (STANDARD.name.equals(name)) return STANDARD;
      for (DynamicRange range : TEN_BIT) if (range.name.equals(name)) return range;
      return null;
    }

    /** How hwio spells camera profile {@code profile}: its own name where it streams it, else Android's constant name (a profile the hardware has and hwio doesn't carry yet). */
    static String spelling(long profile) {
      if (profile == STANDARD.profile) return STANDARD.name;
      for (DynamicRange range : TEN_BIT) if (range.profile == profile) return range.name;
      return constantName(DynamicRangeProfiles.class, "", profile);
    }

    /** Whether the phone's default HEVC encoder, the one {@link #mime} streams with, takes this profile. */
    boolean encodes() throws IOException {
      if (!mime.equals(MediaFormat.MIMETYPE_VIDEO_HEVC)) return false;
      MediaCodec probe = MediaCodec.createEncoderByType(mime);
      try {
        for (MediaCodecInfo.CodecProfileLevel level : probe.getCodecInfo().getCapabilitiesForType(mime).profileLevels) if (level.profile == hevcProfile) return true;
        return false;
      } finally {
        probe.release();
      }
    }

    /** What camera {@code id} streams in for {@link #dynamicRangeAsked}; a profile it or the encoder can't carry, asked by name, exits {@link #EXIT_UNSUPPORTED} naming what it can. */
    static DynamicRange of(String id, CameraCharacteristics characteristics) throws IOException {
      String asked = dynamicRangeAsked;
      if (asked.equals(STANDARD.name)) return STANDARD;
      Set<Long> offered = new java.util.HashSet<>();
      DynamicRangeProfiles profiles = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU ? characteristics.get(CameraCharacteristics.REQUEST_AVAILABLE_DYNAMIC_RANGE_PROFILES) : null;
      if (profiles != null) offered.addAll(profiles.getSupportedProfiles());
      List<String> carried = new ArrayList<>(List.of(STANDARD.name));
      for (DynamicRange range : TEN_BIT) {
        if (!offered.contains(range.profile) || !range.encodes()) continue;
        if (asked.equals("auto") || asked.equals(range.name)) return range;
        carried.add(range.name);
      }
      if (asked.equals("auto")) return STANDARD;
      fail(EXIT_UNSUPPORTED, "camera " + id + " can't stream " + asked + ": that needs its 10-bit output and an HEVC encoder for it (codec=hevc or auto); it streams " + String.join(", ", carried));
      return STANDARD;
    }
  }

  private static boolean hasEncoder(String type, boolean hardware) {
    for (MediaCodecInfo info : new MediaCodecList(MediaCodecList.REGULAR_CODECS).getCodecInfos())
      if (info.isEncoder() && (!hardware || info.isHardwareAccelerated()) && Arrays.asList(info.getSupportedTypes()).contains(type)) return true;
    return false;
  }

  /** What the phone's default encoder for {@link #mime}, the one every stream gets, can take. */
  static MediaCodecInfo.VideoCapabilities encoderCapabilities() throws IOException {
    MediaCodec probe = MediaCodec.createEncoderByType(mime);
    MediaCodecInfo.VideoCapabilities encoder =
        probe.getCodecInfo().getCapabilitiesForType(mime).getVideoCapabilities();
    probe.release();
    return encoder;
  }

  private static void fitEncoder(List<Output> cameras, List<Held> held) throws Exception {
    MediaCodecInfo.VideoCapabilities encoder = encoderCapabilities();
    double taken = Held.load(held, encoder);
    while (true) {
      double load = taken;
      for (Output camera : cameras) load += camera.load(encoder);
      if (load <= MAX_LOAD) return;
      Output top = cameras.get(0);
      for (Output camera : cameras) if (camera.fps() > top.fps()) top = camera;
      Output largest = cameras.get(0);
      for (Output camera : cameras)
        if ((long) camera.size().getWidth() * camera.size().getHeight() > (long) largest.size().getWidth() * largest.size().getHeight()) largest = camera;
      boolean evenRates = true;
      for (Output camera : cameras) evenRates &= camera.fps() == top.fps();
      if (!(evenRates ? largest.stepDown(false) : top.stepDown(true)))
        fail(EXIT_UNSUPPORTED, "this phone's encoder can't keep up with these cameras at any size or rate"
            + Held.refusal(held, load, "stream fewer cameras"));
    }
  }

  /** Share of the encoder one stream takes: its rate over what the encoder sustains at its size (0 when unknown, infinite when unsupported). */
  static double load(MediaCodecInfo.VideoCapabilities encoder, int width, int height, int fps) {
    if (!encoder.areSizeAndRateSupported(width, height, fps)) return Double.POSITIVE_INFINITY;
    Range<Double> sustained = encoder.getAchievableFrameRatesFor(width, height);
    return sustained == null ? 0 : fps / ((sustained.getLower() + sustained.getUpper()) / 2);
  }

  /** An encoder another of the phone's groups takes ({@code held=<stream>:<W>x<H>@<fps>[:starting],...}, {@code Held} in core.ts): another process, so only this argument lets the streams here count it against {@link #MAX_LOAD}. {@code starting}: that group is starting, and its size and rate are the most it may ask for. */
  static final class Held {
    final String stream;
    final int width;
    final int height;
    final int fps;
    final boolean starting;

    private Held(String stream, int width, int height, int fps, boolean starting) {
      this.stream = stream;
      this.width = width;
      this.height = height;
      this.fps = fps;
      this.starting = starting;
    }

    static List<Held> parse(String value, String usage) {
      List<Held> held = new ArrayList<>();
      for (String one : value.split(",")) {
        if (one.isEmpty()) continue;
        java.util.regex.Matcher match = java.util.regex.Pattern.compile("([a-z][a-z0-9-]*):(\\d+)x(\\d+)@(\\d+)(:starting)?").matcher(one);
        if (!match.matches()) fail(EXIT_UNSUPPORTED, "bad held entry " + one + "; " + usage);
        held.add(new Held(match.group(1), Integer.parseInt(match.group(2)), Integer.parseInt(match.group(3)), Integer.parseInt(match.group(4)), match.group(5) != null));
      }
      return held;
    }

    static double load(List<Held> held, MediaCodecInfo.VideoCapabilities encoder) {
      double load = 0;
      for (Held one : held) load += HwioServer.load(encoder, one.width, one.height, one.fps);
      return load;
    }

    /**
     * A refusal's cause and repair, empty with nothing held: {@code " beside <each held> (load <x> of <max>); turn off <streams>, or <repair>"}, each held as {@code the <stream> <W>x<H> at <fps> fps the phone streams}, or while starting {@code the starting <stream>, which may ask for up to <W>x<H> at <fps> fps}. {@code load} is the whole load that fails, this phone's held streams included.
     * - Prints {@code refused-beside <stream>,...} on stdout first ({@code SERVER.beside} in core.ts): how hwio reads what to wait for, so these words can change.
     */
    static String refusal(List<Held> held, double load, String repair) {
      if (held.isEmpty()) return "";
      List<String> named = new ArrayList<>(), names = new ArrayList<>();
      for (Held one : held) {
        String size = one.width + "x" + one.height + " at " + one.fps + " fps";
        named.add(one.starting ? "the starting " + one.stream + ", which may ask for up to " + size : "the " + one.stream + " " + size + " the phone streams");
        names.add(one.stream);
      }
      System.out.println("refused-beside " + String.join(",", names));
      System.out.flush();
      return " beside " + String.join(", ", named) + " (load " + String.format(java.util.Locale.ROOT, "%.2f of %.2f", load, MAX_LOAD) + "); turn off "
          + String.join(", ", names) + ", or " + repair;
    }
  }

  static void fail(int code, String message) {
    System.err.println(message);
    System.err.flush();
    exit(code);
  }

  /** Every camera this process has open, closed on the way out ({@link #exit}). */
  static final Set<CameraDevice> OPEN = java.util.concurrent.ConcurrentHashMap.newKeySet();

  /** What else to free on the way out, like {@link #OPEN}: a mirrored screen's display. */
  static final List<Runnable> ON_EXIT = new java.util.concurrent.CopyOnWriteArrayList<>();

  /**
   * Runs {@code open} once another app lets go of camera {@code id}, saying on stderr that {@code names} waits to {@code start}, and when the wait is over ({@code SERVER.busy} in core.ts).
   * - Android refuses a shell process the camera while a foreground app has it ("Higher-priority client", measured on the Pixel 5a), so hwio never takes it back, only waits.
   */
  static void whenFree(CameraManager manager, String id, Handler handler, String names, String start, Runnable open) {
    System.err.println(names + " camera in use by another app; " + start + " when it lets go");
    manager.registerAvailabilityCallback(new CameraManager.AvailabilityCallback() {
      private boolean over;

      @Override
      public void onCameraAvailable(String available) {
        if (!available.equals(id) || over) return;
        over = true;
        manager.unregisterAvailabilityCallback(this);
        System.err.println(names + " camera let go by the other app");
        open.run();
      }
    }, handler);
  }

  /** Closes every open camera and runs {@link #ON_EXIT}, then exits. Left to process death, the camera service frees them only once it notices, and the server replacing this one meanwhile got "too many cameras open" (ERROR_MAX_CAMERAS_IN_USE, measured on the Pixel 5a); close() tells it at once. */
  static void exit(int code) {
    for (CameraDevice camera : OPEN) {
      try {
        camera.close();
      } catch (RuntimeException ignored) {
        // Already gone: nothing left to free.
      }
    }
    for (Runnable free : ON_EXIT) {
      try {
        free.run();
      } catch (RuntimeException ignored) {
        // Already gone: nothing left to free.
      }
    }
    System.exit(code);
  }

  /** Each physical camera id's lens name, to log which glass a zooming camera is on. */
  private static final Map<String, String> GLASS = new HashMap<>();

  /** Where stdin's lines go once the cameras stream; until then they're ignored. */
  private static volatile Consumer<String> control = line -> {};

  /** stdin carries clock pings ({@link #clock}) and control lines ({@link #command}), and closes when the adb shell that started this ends; without a tty, nothing else would stop it. */
  private static void watchStdin() {
    Thread watcher = new Thread(() -> {
      try {
        java.io.BufferedReader in = new java.io.BufferedReader(new java.io.InputStreamReader(System.in));
        for (String line; (line = in.readLine()) != null; ) {
          if (line.startsWith("clock ")) clock(line.trim());
          else if (!line.isBlank()) control.accept(line.trim());
        }
      } catch (IOException ignored) {
      }
      exit(0);
    });
    watcher.setDaemon(true);
    watcher.start();
  }

  /** {@code clock <id>} -> {@code clock <id> <ns>} on stdout, answered on the stdin thread whatever the cameras are doing: the boot clock every stream's PTS is stamped on and the monotonic clock ({@code System.nanoTime}) a camera may really stamp on, read together as the reply leaves, so hwio can map either onto its own. */
  private static void clock(String ping) {
    long boot = SystemClock.elapsedRealtimeNanos(), monotonic = System.nanoTime();
    System.out.println(ping + " " + boot + " " + monotonic);
    System.out.flush();
  }

  /**
   * One control line from stdin:
   * - {@code set <stream> <ms> <ease> <key>=<value>...} sets the camera {@code stream} comes from ({@link Controls}), numbers reached over {@code ms} from wherever they are now. {@code ease} is the easing's progress sampled at evenly spaced times from 0 to 1, comma-separated (CSS {@code linear()} stops; may overshoot 0 and 1).
   * - {@code late <stream>}: {@code stream}'s frames reach the viewer queued past what its link carries, somewhere downstream of this phone's writer (adb, Wi-Fi), so its bitrate halves as if its own queue overflowed ({@link LinkRate#behind}).
   * - {@code photo <id> <stream> <jpg|dng> <orient> <patience ms>}: one photo from the camera or lens {@code stream} is of, which streams on ({@link Still#live}).
   */
  private static void command(String line, List<Output> outputs) {
    String[] words = line.split("\\s+");
    try {
      if (words[0].equals(Still.NAME) && words.length == 6) {
        photo(words, outputs);
        return;
      }
      boolean late = words[0].equals("late") && words.length == 2;
      if (!late && (!words[0].equals("set") || words.length < 5)) throw new IllegalArgumentException("expected set <stream> <ms> <ease> <key>=<value>..., late <stream> or photo <id> <stream> <jpg|dng> <orient> <patience ms>");
      Output output = null;
      for (Output candidate : outputs) if (candidate.name.equals(words[1])) output = candidate;
      if (output == null || late && output.encoder == null) throw new IllegalArgumentException("no " + words[1] + " stream running");
      if (late) {
        output.encoder.link.behind();
        return;
      }
      String[] samples = words[3].split(",");
      float[] ease = new float[samples.length];
      for (int i = 0; i < samples.length; i++) ease[i] = Float.parseFloat(samples[i]);
      if (ease.length < 2) throw new IllegalArgumentException("an ease needs at least 2 samples");
      output.device.set(output, Long.parseLong(words[2]), ease, Arrays.copyOfRange(words, 4, words.length));
    } catch (Exception e) {
      System.err.println("ignored \"" + line + "\": " + e.getMessage());
    }
  }

  /** Takes the photos asked of streaming cameras, one at a time. Its thread starts at the first. */
  private static final ExecutorService PHOTOS = Executors.newSingleThreadExecutor(task -> new Thread(task, "photo"));

  private static void photo(String[] words, List<Output> outputs) {
    long patienceMs = Long.parseLong(words[5]);
    for (Output output : outputs)
      if (output.name.equals(words[2])) {
        Still.Reply reply = new Still.Reply(words[1], output.socketName + "-photo-" + words[1], Still.deadline(patienceMs));
        PHOTOS.execute(() -> Still.live(output.device, output.lens, words[3], words[4], patienceMs, output.device.handler, reply));
        return;
      }
    throw new IllegalArgumentException("no " + words[2] + " stream running");
  }

  /** scrcpy's shims give the shell user a working CameraManager and AudioRecord on every Android version scrcpy supports. */
  private static void applyWorkarounds() {
    try {
      Class.forName("com.genymobile.scrcpy.Workarounds").getMethod("apply").invoke(null);
    } catch (ReflectiveOperationException e) {
      fail(EXIT_UNSUPPORTED, "this scrcpy server no longer has the shims hwio borrows (" + e + ")");
    }
  }

  static CameraManager cameraManager() {
    try {
      return (CameraManager)
          Class.forName("com.genymobile.scrcpy.wrappers.ServiceManager").getMethod("getCameraManager").invoke(null);
    } catch (ReflectiveOperationException e) {
      fail(EXIT_UNSUPPORTED, "this scrcpy server no longer has the camera shims hwio borrows (" + e + ")");
      return null;
    }
  }

  private static JSONObject list(CameraManager manager) throws Exception {
    JSONArray cameras = new JSONArray();
    for (String id : manager.getCameraIdList()) {
      CameraCharacteristics characteristics = manager.getCameraCharacteristics(id);
      JSONArray sizes = new JSONArray();
      for (Size size : characteristics.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP).getOutputSizes(MediaCodec.class))
        sizes.put(size.toString());
      Set<Integer> rates = new TreeSet<>();
      for (Range<Integer> range : characteristics.get(CameraCharacteristics.CONTROL_AE_AVAILABLE_TARGET_FPS_RANGES))
        rates.add(range.getUpper());
      JSONArray highSpeed = new JSONArray();
      android.hardware.camera2.params.StreamConfigurationMap map = characteristics.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP);
      for (Size size : map.getHighSpeedVideoSizes()) {
        Set<Integer> fast = new TreeSet<>();
        for (Range<Integer> range : map.getHighSpeedVideoFpsRangesFor(size)) if (range.getLower().equals(range.getUpper())) fast.add(range.getUpper());
        for (int fps : fast) highSpeed.put(size + "@" + fps);
      }
      JSONArray dynamicRange = new JSONArray();
      android.hardware.camera2.params.DynamicRangeProfiles profiles =
          Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU ? characteristics.get(CameraCharacteristics.REQUEST_AVAILABLE_DYNAMIC_RANGE_PROFILES) : null;
      if (profiles != null)
        for (long profile : profiles.getSupportedProfiles()) dynamicRange.put(DynamicRange.spelling(profile));
      cameras.put(new JSONObject()
          .put("id", id)
          .put("facing", facingOf(characteristics))
          .put("sizes", sizes)
          .put("fps", new JSONArray(rates))
          .put("highSpeed", highSpeed)
          .put("dynamicRange", dynamicRange)
          .put("controls", Controls.offers(characteristics)));
    }
    JSONArray concurrent = new JSONArray();
    for (Set<String> combo : manager.getConcurrentCameraIds()) concurrent.put(new JSONArray(combo));
    JSONArray lenses = new JSONArray();
    for (Lens lens : lenses(manager))
      lenses.put(new JSONObject().put("name", lens.name).put("id", lens.id).put("physical", lens.physical == null ? JSONObject.NULL : lens.physical)
          .put("facing", lens.facing).put("equivalentMm", Math.round(lens.equivalentMm)).put("zoom", Math.round(lens.zoom * 100) / 100.0)
          .put("photos", Still.photos(manager.getCameraCharacteristics(lens.physical == null ? lens.id : lens.physical))));
    JSONObject encoders = new JSONObject();
    for (String[] codec : new String[][] {{"h264", MediaFormat.MIMETYPE_VIDEO_AVC, "AVCProfile"}, {"hevc", MediaFormat.MIMETYPE_VIDEO_HEVC, "HEVCProfile"}}) {
      if (!hasEncoder(codec[1], false)) continue;
      MediaCodec probe = MediaCodec.createEncoderByType(codec[1]);
      Set<String> names = new TreeSet<>();
      for (MediaCodecInfo.CodecProfileLevel level : probe.getCodecInfo().getCapabilitiesForType(codec[1]).profileLevels)
        names.add(constantName(MediaCodecInfo.CodecProfileLevel.class, codec[2], level.profile));
      probe.release();
      encoders.put(codec[0], new JSONArray(names));
    }
    return new JSONObject().put("cameras", cameras).put("concurrent", concurrent).put("lenses", lenses).put("encoders", encoders);
  }

  /** The name of {@code type}'s public static constant {@code prefix…} equal to {@code value}, without the prefix, as the SDK spells it; the number itself where none is (an OEM's own). */
  static String constantName(Class<?> type, String prefix, long value) {
    for (java.lang.reflect.Field field : type.getFields()) {
      if (!java.lang.reflect.Modifier.isStatic(field.getModifiers()) || !field.getName().startsWith(prefix)) continue;
      try {
        Object constant = field.get(null);
        if (constant instanceof Number && ((Number) constant).longValue() == value) return field.getName().substring(prefix.length());
      } catch (IllegalAccessException ignored) {
      }
    }
    return String.valueOf(value);
  }

  /** A lens a stream can name. {@code back} and {@code front} are each facing's default camera, as the camera app opens it (a logical multi-camera that picks its own glass as it zooms); every piece of glass behind them is named by how its field of view compares with that default's, which scales to any phone: the default's own lens is {@code wide}, wider ones {@code ultrawide}, {@code ultrawide2}… (nearest first), narrower ones {@code tele}, {@code tele2}… (nearest first), front ones prefixed {@code front-}. Lenses inside a logical multi-camera stream together from its one session; separate camera ids follow the phone's concurrency table. */
  static final class Lens {
    final String id;
    /** The physical camera inside {@link #id}, a logical multi-camera; null to stream {@link #id} itself. */
    final String physical;
    final String facing;
    /** 35 mm-equivalent focal length: focal length × 43.27 mm (a 35 mm frame's diagonal) / the sensor's diagonal. */
    final double equivalentMm;
    /** The glass itself: one focal length is one lens, whatever sensor modes it's listed in. In hundredths of a mm. */
    final long focalKey;
    /** The sensor's diagonal in mm: the largest of a lens's modes is its full readout; smaller ones are crops of it. */
    final double sensorMm;
    String name;
    double zoom = 1;
    /** Whether this is the glass its facing's default camera ({@code back}, {@code front}) frames at 1×: the one lens a constrained high-speed session reaches, through that camera, as Camera2 refuses one on a physical camera. */
    boolean defaultGlass;

    Lens(String name, String id, String physical, String facing, CameraCharacteristics characteristics) {
      this.name = name;
      this.id = id;
      this.physical = physical;
      this.facing = facing;
      float[] focal = characteristics.get(CameraCharacteristics.LENS_INFO_AVAILABLE_FOCAL_LENGTHS);
      android.util.SizeF sensor = characteristics.get(CameraCharacteristics.SENSOR_INFO_PHYSICAL_SIZE);
      sensorMm = sensor == null ? 0 : Math.hypot(sensor.getWidth(), sensor.getHeight());
      focalKey = focal == null || focal.length == 0 ? 0 : Math.round(focal[0] * 100);
      equivalentMm = focalKey == 0 || sensorMm == 0 ? 0 : focal[0] * 43.27 / sensorMm;
    }
  }

  /** The lens called {@code name}; none exits {@link #EXIT_UNSUPPORTED}, naming those there are. */
  static Lens named(List<Lens> lenses, String name) {
    List<String> names = new ArrayList<>();
    for (Lens lens : lenses) {
      if (lens.name.equals(name)) return lens;
      names.add(lens.name);
    }
    fail(EXIT_UNSUPPORTED, "no " + name + " camera on this phone; it has " + String.join(", ", names));
    return null;
  }

  /** Clockwise quarter turns that stand {@code lens}'s picture upright on a phone turned {@code rotation} quarter turns counterclockwise from portrait. */
  static int turns(Lens lens, int sensorOrientation, int rotation) {
    int degrees = lens.facing.equals("front") ? sensorOrientation + rotation * 90 : sensorOrientation - rotation * 90;
    return (degrees % 360 + 360) % 360 / 90;
  }

  /** Whether a camera can feed an encoder: it outputs ordinary frames, not protected ones (the Pixel 4's face-unlock IR pair). */
  private static boolean streamable(CameraCharacteristics characteristics) {
    int[] capabilities = characteristics.get(CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES);
    if (capabilities == null) return false;
    boolean ordinary = false;
    for (int capability : capabilities) {
      if (capability == CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES_SECURE_IMAGE_DATA) return false;
      ordinary |= capability == CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES_BACKWARD_COMPATIBLE;
    }
    return ordinary;
  }

  private static String facingOf(CameraCharacteristics characteristics) {
    Integer lens = characteristics.get(CameraCharacteristics.LENS_FACING);
    return lens == null ? "other" : lens == CameraCharacteristics.LENS_FACING_FRONT ? "front"
        : lens == CameraCharacteristics.LENS_FACING_BACK ? "back" : "external";
  }

  /** Every stream name this phone's cameras answer to: {@code back}, {@code front}, then each lens (see {@link Lens}). */
  static List<Lens> lenses(CameraManager manager) throws Exception {
    List<Lens> all = new ArrayList<>();
    for (String facing : new String[] {"back", "front"}) {
      String main = null;
      for (String id : manager.getCameraIdList())
        if (main == null && facing.equals(facingOf(manager.getCameraCharacteristics(id)))) main = id;
      if (main == null) continue;
      Lens primary = new Lens(facing, main, null, facing, manager.getCameraCharacteristics(main));
      all.add(primary);
      // Each piece of glass once, at its full readout: Pixels list sensor crops (2× of the main, 10× of the tele) as more physical cameras with the same focal length and a smaller sensor. Those are zoom levels of a lens, not lenses.
      Map<Long, Lens> glass = new HashMap<>();
      // Every physical id by its glass: a HAL may hide extra ids on one glass (the 7 Pro's 5 and 6 crop the wide and tele).
      Map<String, Long> sharesGlass = new HashMap<>();
      for (String id : manager.getCameraIdList()) {
        CameraCharacteristics characteristics = manager.getCameraCharacteristics(id);
        if (!facing.equals(facingOf(characteristics)) || !streamable(characteristics)) continue;
        Set<String> physical = characteristics.getPhysicalCameraIds();
        if (physical.isEmpty()) {
          keepFullest(glass, new Lens(null, id, null, facing, characteristics));
        }
        for (String part : physical) {
          CameraCharacteristics own = manager.getCameraCharacteristics(part);
          Lens lens = new Lens(null, id, part, facing, own);
          sharesGlass.put(part, lens.focalKey);
          if (streamable(own)) keepFullest(glass, lens);
        }
      }
      Map<Long, Lens> distinct = new TreeMap<>();
      for (Lens lens : glass.values()) distinct.putIfAbsent(Math.round(lens.equivalentMm), lens);
      long reference = Math.round(primary.equivalentMm);
      String prefix = facing.equals("front") ? "front-" : "";
      List<Lens> wider = new ArrayList<>(), narrower = new ArrayList<>();
      for (Map.Entry<Long, Lens> entry : distinct.entrySet()) {
        Lens lens = entry.getValue();
        lens.zoom = primary.equivalentMm > 0 ? lens.equivalentMm / primary.equivalentMm : 1;
        if (entry.getKey() == reference) {
          lens.name = prefix + "wide";
          lens.defaultGlass = true;
        }
        else if (entry.getKey() < reference) wider.add(0, lens);
        else narrower.add(lens);
      }
      for (int i = 0; i < wider.size(); i++) wider.get(i).name = prefix + "ultrawide" + (i == 0 ? "" : String.valueOf(i + 1));
      for (int i = 0; i < narrower.size(); i++) narrower.get(i).name = prefix + "tele" + (i == 0 ? "" : String.valueOf(i + 1));
      for (Lens lens : distinct.values()) if (lens.name != null) all.add(lens);
      for (Map.Entry<String, Long> part : sharesGlass.entrySet()) {
        Lens kept = glass.get(part.getValue());
        Lens named = kept == null ? null : distinct.get(Math.round(kept.equivalentMm));
        if (named != null && named.name != null) GLASS.put(part.getKey(), named.name);
      }
    }
    return all;
  }

  /** Adds {@code lens} to {@code glass}, unless that glass is already there with a sensor at least as large. */
  private static void keepFullest(Map<Long, Lens> glass, Lens lens) {
    Lens known = glass.get(lens.focalKey);
    if (known == null || lens.sensorMm > known.sensorMm) glass.put(lens.focalKey, lens);
  }

  private static void checkConcurrent(CameraManager manager, Set<String> wanted) throws Exception {
    if (wanted.size() < 2) return;
    Set<Set<String>> supported = manager.getConcurrentCameraIds();
    for (Set<String> combo : supported) if (combo.containsAll(wanted)) return;
    fail(EXIT_UNSUPPORTED, supported.isEmpty() ? "this phone streams one camera at a time (lenses of one camera stream together)"
        : "this phone can't stream cameras " + wanted + " at once, only " + supported);
  }

  /** Which way up the phone is, from its accelerometer, as {@code Surface.ROTATION_*}: quarter turns counterclockwise from upright portrait. {@code auto} reads it once at start; {@code follow} keeps reading and exits {@link #EXIT_TURNED} once a new way up has held as long as the restart it costs; a number pins it. A phone lying flat (tilted past AOSP's own WindowOrientationListener MAX_TILT, 80°) has no way up: it streams the sensor's native landscape, as hwio always has. */
  static final class Orientation implements SensorEventListener {
    private static final int MAX_TILT = 80;
    private static final int LANDSCAPE = 1;
    /** The first accelerometer reading came 88-103 ms after asking (Pixel 4 XL, 5a, measured); past this there is none. */
    private static final long FIRST_READING_MS = 500;
    /** A restart took ~1.5 s (measured); a turn must hold that long before it is worth one. */
    private static final long SETTLE_MS = 1500;
    private final String mode;
    private final Handler handler;
    private SensorManager sensors;
    private volatile int reading = -1;
    private volatile int streaming = -1;
    private int candidate = -1;
    private long candidateSince;
    private final CountDownLatch first = new CountDownLatch(1);

    Orientation(Handler handler, String mode) {
      this.handler = handler;
      this.mode = mode;
      if (!mode.equals("auto") && !mode.equals("follow")) return;
      try {
        Context context = (Context) Class.forName("com.genymobile.scrcpy.FakeContext").getMethod("get").invoke(null);
        sensors = (SensorManager) context.getSystemService(Context.SENSOR_SERVICE);
        Sensor accelerometer = sensors.getDefaultSensor(Sensor.TYPE_ACCELEROMETER);
        if (accelerometer == null || !sensors.registerListener(this, accelerometer, SensorManager.SENSOR_DELAY_NORMAL, handler))
          first.countDown();
      } catch (ReflectiveOperationException e) {
        first.countDown();
      }
    }

    /** The way up to stream at start. */
    int initial() throws InterruptedException {
      if (!mode.equals("auto") && !mode.equals("follow")) return Integer.parseInt(mode) / 90 % 4;
      first.await(FIRST_READING_MS, TimeUnit.MILLISECONDS);
      if (mode.equals("auto") && sensors != null) sensors.unregisterListener(this);
      return reading < 0 ? LANDSCAPE : reading;
    }

    /** From here, under {@code follow}, a settled turn away from {@code rotation} ends this run. */
    void follow(int rotation) {
      streaming = rotation;
    }

    @Override
    public void onSensorChanged(SensorEvent event) {
      float x = event.values[0], y = event.values[1], z = event.values[2];
      double magnitude = Math.sqrt(x * x + y * y + z * z);
      if (magnitude > 0 && Math.abs(Math.toDegrees(Math.asin(z / magnitude))) <= MAX_TILT) {
        int angle = (int) Math.round(-Math.toDegrees(Math.atan2(-x, y)));
        reading = ((angle + 360) % 360 + 45) / 90 % 4;
      }
      first.countDown();
      if (!mode.equals("follow") || reading < 0) return;
      long now = android.os.SystemClock.elapsedRealtime();
      if (reading != candidate) {
        candidate = reading;
        candidateSince = now;
      } else if (streaming >= 0 && candidate != streaming && now - candidateSince >= SETTLE_MS) {
        fail(EXIT_TURNED, "turned to rotation " + candidate * 90);
      }
    }

    @Override
    public void onAccuracyChanged(Sensor sensor, int accuracy) {}
  }

  /** One opened camera id: one capture session at one frame rate, feeding each of its outputs (itself, or its lenses), and, while a photo is taken, another that reaches the photo too. */
  private static final class Device implements Still.Source {
    final String id;
    final CameraCharacteristics characteristics;
    final List<Output> outputs = new ArrayList<>();
    /** This camera's frame-rate ranges at or under the bound, best first: highest top, then highest floor. */
    private final List<Range<Integer>> rates = new ArrayList<>();
    private int rate;
    private CameraDevice device;
    /** The rates in {@link #rates} only a constrained high-speed session runs (see {@link #highSpeedRates}). */
    private final Set<Range<Integer>> highSpeed = new java.util.HashSet<>();

    /** {@code auto}, {@code on} or {@code off}: see {@link Output#startRelay}. */
    private final String relay;

    /** The dynamic range its outputs stream in ({@link DynamicRange#of}). */
    final DynamicRange dynamicRange;

    Device(CameraManager manager, String id, String relay) throws Exception {
      this.id = id;
      this.relay = relay;
      characteristics = manager.getCameraCharacteristics(id);
      dynamicRange = DynamicRange.of(id, characteristics);
      if (dynamicRange != DynamicRange.STANDARD) System.err.println("camera " + id + " streams " + dynamicRange.name + ": 10-bit BT.2020, HEVC " + constantName(MediaCodecInfo.CodecProfileLevel.class, "HEVCProfile", dynamicRange.hevcProfile));
    }

    /**
     * Keeps this camera's rates at or under {@code maxFps} and under what each of its outputs' sizes streams at ({@link Output#fastest}): the rate ranges are the camera's, not its sizes', and a full 4:3 sensor asked 60 errored on the Pixel 5a and ran ~26 fps on the 4 XL and 10 (measured).
     * - With no rate left under a size's own limit, that output takes its next size down, so a bound of {@code max} still streams.
     */
    void chooseRates(int maxFps) {
      Range<Integer>[] ranges = characteristics.get(CameraCharacteristics.CONTROL_AE_AVAILABLE_TARGET_FPS_RANGES);
      while (true) {
        int cap = maxFps;
        Output slowest = null;
        for (Output output : outputs)
          if (output.fastest() < cap) {
            cap = output.fastest();
            slowest = output;
          }
        rates.clear();
        highSpeed.clear();
        for (Range<Integer> range : ranges) if (range.getUpper() <= cap) rates.add(range);
        for (Range<Integer> range : highSpeedRates())
          if (range.getUpper() <= cap && !rates.contains(range)) {
            rates.add(range);
            highSpeed.add(range);
          }
        if (!rates.isEmpty() || slowest == null || !slowest.smaller()) break;
      }
      rates.sort((x, y) -> !x.getUpper().equals(y.getUpper()) ? y.getUpper() - x.getUpper() : y.getLower() - x.getLower());
      if (rates.isEmpty()) fail(EXIT_UNSUPPORTED, "camera " + id + " can't run at " + maxFps + " fps or less; it offers " + Arrays.toString(ranges));
    }

    int fps() {
      return rates.get(rate).getUpper();
    }

    /**
     * The fixed rates above its ordinary ones this camera runs its one output's size at in a constrained high-speed session (Camera2's slow-motion mode: every Pixel hwio has met offers 1080p and 720p at 120 and 240), empty where it can't: a camera with no such mode, a size it lists none for, or more than one output (a session takes two surfaces of one size at most, and no lens of a multi-camera).
     * - Only fixed ranges ({@code [120,120]}, not {@code [30,120]}): Camera2 allows a variable one only for a session with no encoder in it.
     * - A {@code wide} lens runs it through its default camera at 1× ({@link #throughDefault}), checked to stay on its glass; other lenses can't (the camera picks the glass at 1×).
     */
    List<Range<Integer>> highSpeedRates() {
      List<Range<Integer>> fixed = new ArrayList<>();
      if (outputs.size() != 1 || outputs.get(0).lens.physical != null && !outputs.get(0).lens.defaultGlass) return fixed;
      int[] capabilities = characteristics.get(CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES);
      boolean capable = false;
      for (int capability : capabilities == null ? new int[0] : capabilities)
        capable |= capability == CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES_CONSTRAINED_HIGH_SPEED_VIDEO;
      if (!capable) return fixed;
      android.hardware.camera2.params.StreamConfigurationMap map = characteristics.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP);
      Size size = outputs.get(0).size();
      if (!Arrays.asList(map.getHighSpeedVideoSizes()).contains(size)) return fixed;
      for (Range<Integer> range : map.getHighSpeedVideoFpsRangesFor(size))
        if (range.getLower().equals(range.getUpper()) && !fixed.contains(range)) fixed.add(range);
      return fixed;
    }

    /** Every rate this camera offers at or under the bound, highest first, comma-separated: where a slower restart can land. */
    String rateList() {
      return rates.stream().map(Range::getUpper).distinct().map(String::valueOf).collect(java.util.stream.Collectors.joining(","));
    }

    /** The zoom that shows each lens whole, or null to leave the camera at 1×. Every lens stream of a camera frames what the camera's zoom frames, as far as its glass reaches: at 1× a 0.6× ultrawide is cropped to the wide's view (measured on the Pixel 5a: 61% of its sensor). At the camera's widest zoom every lens shows its whole sensor. */
    Float rawZoom() {
      boolean lenses = false;
      for (Output output : outputs) lenses |= output.lens.physical != null && !throughDefault;
      Range<Float> range = characteristics.get(CameraCharacteristics.CONTROL_ZOOM_RATIO_RANGE);
      return lenses && range != null ? range.getLower() : null;
    }

    /** One frame-rate step down for every output; false at the lowest. */
    boolean slowDown() {
      int lower = rate;
      while (lower < rates.size() && rates.get(lower).getUpper() >= fps()) lower++;
      if (lower == rates.size()) return false;
      rate = lower;
      return true;
    }

    /** Waiting for another app to let go of this camera (`open`). */
    volatile boolean waiting;

    /** Opens this camera, or, while another app holds it, opens it once that app lets go ({@link HwioServer#whenFree}). */
    void open(CameraManager manager, Handler handler, CountDownLatch opened) throws Exception {
      String names = outputs.stream().map(output -> output.name).collect(java.util.stream.Collectors.joining("+"));
      try {
        manager.openCamera(id, new CameraDevice.StateCallback() {
          @Override
          public void onOpened(CameraDevice camera) {
            device = camera;
            OPEN.add(camera);
            opened.countDown();
          }

          @Override
          public void onDisconnected(CameraDevice camera) {
            fail(EXIT_TAKEN, names + " camera taken by another app; resuming when it lets go");
          }

          @Override
          public void onError(CameraDevice camera, int error) {
            if (error == ERROR_CAMERA_IN_USE && device == null) awaitFree(manager, handler, opened, names);
            // checkConcurrent already refused what the phone can't open together, so too many cameras open means another process still holds one: often the server this one replaced, still letting go (measured on the Pixel 5a).
            else if (error == ERROR_MAX_CAMERAS_IN_USE) fail(1, names + " camera busy: another process still holds a camera; retrying");
            // A photo's doing says nothing of the streams, which start again as they were.
            else if (error == ERROR_CAMERA_DEVICE && photographing) fail(1, names + " camera failed taking a photo while streaming (device error); starting it again");
            // A device error is what a size the pipeline can't carry straight to the encoder gives (the Pixel 5a's full 4032x3024 sensor, measured; it restarts the camera service): stepping down costs little, since hwio climbs back once a set holds.
            else if (error == ERROR_CAMERA_DEVICE) fail(EXIT_OVERLOADED, names + " camera failed at this size and rate (device error)");
            else fail(1, names + " camera error " + error);
          }
        }, handler);
      } catch (CameraAccessException e) {
        if (e.getReason() != CameraAccessException.CAMERA_IN_USE) throw e;
        awaitFree(manager, handler, opened, names);
      }
    }

    private void awaitFree(CameraManager manager, Handler handler, CountDownLatch opened, String names) {
      if (waiting) return;
      waiting = true;
      whenFree(manager, id, handler, names, "starting", () -> {
        waiting = false;
        try {
          open(manager, handler, opened);
        } catch (Exception e) {
          fail(1, names + " camera: " + e);
        }
      });
    }

    /** What runs the streams; null while one session gives way to another, when settings wait for the next to take them. */
    private CameraCaptureSession session;
    /** How many sessions were asked for: only the last counts ({@link #configure}). */
    private int sessions;
    /** The streams' own session, which a photo's gives back to: its outputs, kept so the camera service sees the same ones, and its {@code SessionConfiguration} type. */
    private final List<OutputConfiguration> streams = new ArrayList<>();
    private int streamsType;
    /** Takes each frame's result while a photo's session runs, or null. */
    private Consumer<TotalCaptureResult> watcher;
    /** From a photo's session being asked for until the streams' own gives a frame again. */
    private boolean photographing;
    /** What the steps of every photo and size since the streams last ran alone took, in order, and when the last of them ended ({@link #stepped}). */
    private final List<String> steps = new ArrayList<>();
    private long steppedAt;
    private CaptureRequest.Builder request;
    private Handler handler;
    /** The picture settings every request carries; set once the session is configured. */
    private Controls controls;
    private String glass;
    private boolean settled;
    /** Whether the one {@code wide} output streams through its default camera at 1× rather than its physical id, for the high-speed session only that reaches; each frame is checked to come from its glass. */
    private boolean throughDefault;

    /** Moves the settings' eases on once per frame, so motion is locked to the frames, logs each change of glass, and says {@code <name> settled} ({@code SERVER.settled} in core.ts) once the first exposure is found. */
    private final CameraCaptureSession.CaptureCallback frames = new CameraCaptureSession.CaptureCallback() {
      @Override
      public void onCaptureCompleted(CameraCaptureSession session, CaptureRequest request, TotalCaptureResult result) {
        String physical = result.get(CaptureResult.LOGICAL_MULTI_CAMERA_ACTIVE_PHYSICAL_ID);
        String now = physical == null ? null : GLASS.getOrDefault(physical, "physical camera " + physical);
        // A photo's session may pick its glass as it likes: its photo names the lens itself.
        if (throughDefault && !photographing && now != null && !now.equals(outputs.get(0).lens.name))
          fail(EXIT_UNSUPPORTED, "camera " + id + " moved " + outputs.get(0).lens.name + "'s high-speed stream onto " + now + " glass; ask its ordinary rates, or " + facingOf(characteristics) + " for whichever glass the camera picks");
        if (now != null && !now.equals(glass)) {
          if (glass != null) System.err.printf("camera %s now on %s glass at %.2fx%n", id, now, controls.zoomNow());
          glass = now;
        }
        if (!settled && Controls.exposed(result)) {
          settled = true;
          for (Output output : outputs) System.out.println(output.name + " settled");
        }
        if (controls.observe(result) | controls.step()) send();
        if (watcher != null && session == Device.this.session) watcher.accept(result);
        // By the field, not `session`: a high-speed session's results name the plain one inside it.
        if (photographing && watcher == null && Device.this.session != null) {
          photographing = false;
          stepped("their first frame");
          System.err.println("camera " + id + " photo while streaming: " + String.join(", ", steps));
        }
      }
    };

    /** {@code output}'s stream, then every other this camera feeds, comma-separated: whom a setting it refuses or clamps concerns ({@code refusedSetting} in controls.ts). */
    private String streamsFrom(Output output) {
      StringBuilder names = new StringBuilder(output.name);
      for (Output other : outputs) if (other != output) names.append(',').append(other.name);
      return names.toString();
    }

    /** One {@code set} line's settings for the stream {@code output}: each applied in order, one this camera refuses skipped with its reason, then sent. */
    void set(Output output, long ms, float[] ease, String[] settings) {
      for (String setting : settings) {
        int equals = setting.indexOf('=');
        try {
          if (equals < 1) throw new IllegalArgumentException("expected key=value");
          controls.set(streamsFrom(output), setting.substring(0, equals), setting.substring(equals + 1), ms, ease, output.turns(), output.size());
          System.err.printf("camera %s %s%s%n", id, setting, ms > 0 ? " over " + ms + " ms" : "");
        } catch (RuntimeException e) {
          System.err.println("ignored " + setting + " for " + streamsFrom(output) + ": " + e.getMessage());
        }
      }
      controls.step();
      send();
    }

    private void send() {
      if (session == null) return;
      controls.apply(request);
      try {
        repeat();
      } catch (Exception e) {
        System.err.println("camera " + id + " request failed: " + e);
      }
    }

    /** Repeats {@link #request}: a high-speed session takes it as the burst Camera2 splits it into, one request per frame of each batch the sensor delivers. */
    private void repeat() throws CameraAccessException {
      if (session instanceof android.hardware.camera2.CameraConstrainedHighSpeedCaptureSession)
        session.setRepeatingBurst(((android.hardware.camera2.CameraConstrainedHighSpeedCaptureSession) session).createHighSpeedRequestList(request.build()), frames, handler);
      else session.setRepeatingRequest(request.build(), frames, handler);
    }

    void stream(Handler handler, CountDownLatch streaming) throws Exception {
      this.handler = handler;
      List<Surface> surfaces = new ArrayList<>();
      Range<Integer> fpsRange = rates.get(rate);
      boolean fast = highSpeed.contains(fpsRange);
      throughDefault = fast && outputs.get(0).lens.physical != null;
      for (Output output : outputs) {
        Surface surface = output.startRelay();
        surfaces.add(surface);
        OutputConfiguration configuration = new OutputConfiguration(surface);
        if (output.direct()) configuration.setTimestampBase(OutputConfiguration.TIMESTAMP_BASE_REALTIME);
        if (output.lens.physical != null && !throughDefault) configuration.setPhysicalCameraId(output.lens.physical);
        if (dynamicRange != DynamicRange.STANDARD) configuration.setDynamicRangeProfile(dynamicRange.profile);
        streams.add(configuration);
      }
      if (fast) System.err.println("camera " + id + " in its high-speed mode at " + fpsRange.getUpper() + " fps: the camera keeps exposure, focus and white balance automatic there, ignoring manual settings");
      streamsType = fast ? SessionConfiguration.SESSION_HIGH_SPEED : SessionConfiguration.SESSION_REGULAR;
      configure(streamsType, streams, null, session -> {
        if (session == null) fail(EXIT_OVERLOADED, "camera " + id + " wouldn't configure these streams together at this size and rate");
        try {
          // A live view, not a recording: frames as soon as they're ready over a steady rate.
          request = device.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW);
          for (Surface surface : surfaces) request.addTarget(surface);
          request.set(CaptureRequest.CONTROL_AE_TARGET_FPS_RANGE, fpsRange);
          controls = new Controls(id, characteristics, fps(), rawZoom(), request.build());
          run(session, fpsRange);
          streaming.countDown();
        } catch (Exception e) {
          fail(1, "camera " + id + " request failed: " + e);
        }
      });
    }

    /**
     * Puts a session of {@code outputs} in place of any before it; {@code then} gets it, or null when the camera won't run them together. One replaced before it was ready is dropped.
     * - {@code first}: its first request, or null. Without it Android's camera service configures the session by the last template asked for, and may again at a first request whose session keys differ ({@code Camera3Device::updateSessionParameters}).
     */
    private void configure(int type, List<OutputConfiguration> outputs, CaptureRequest first, Consumer<CameraCaptureSession> then) throws CameraAccessException {
      session = null;
      int mine = ++sessions;
      SessionConfiguration wanted = configuration(type, outputs, configured -> {
        if (mine == sessions) then.accept(configured);
      });
      if (first != null) wanted.setSessionParameters(first);
      device.createCaptureSession(wanted);
    }

    private SessionConfiguration configuration(int type, List<OutputConfiguration> outputs, Consumer<CameraCaptureSession> then) {
      return new SessionConfiguration(type, outputs, handler::post, new CameraCaptureSession.StateCallback() {
        @Override
        public void onConfigured(CameraCaptureSession session) {
          then.accept(session);
        }

        @Override
        public void onConfigureFailed(CameraCaptureSession session) {
          then.accept(null);
        }
      });
    }

    /** {@link #request} at {@code fpsRange}, with the settings as they are by now. */
    private CaptureRequest requestAt(Range<Integer> fpsRange) {
      request.set(CaptureRequest.CONTROL_AE_TARGET_FPS_RANGE, fpsRange);
      controls.apply(request);
      return request.build();
    }

    /** Ends a photo's step, which began as the one before it ended. */
    private void stepped(String step) {
      long now = System.nanoTime();
      steps.add(step + " " + TimeUnit.NANOSECONDS.toMillis(now - steppedAt) + " ms");
      steppedAt = now;
    }

    /** Streams from {@code session} at {@code fpsRange}. */
    private void run(CameraCaptureSession session, Range<Integer> fpsRange) throws CameraAccessException {
      requestAt(fpsRange);
      this.session = session;
      repeat();
    }

    /** The streams with {@code photo} beside them, at their rate, or at the camera's best ordinary one where theirs takes its high-speed mode, which carries no photo. A camera that can say it won't is asked first, so its streams run on untouched. */
    @Override
    public CameraCaptureSession session(OutputConfiguration photo, Consumer<TotalCaptureResult> frames, long deadline) throws Exception {
      List<OutputConfiguration> all = new ArrayList<>(streams);
      all.add(photo);
      try {
        if (!device.isSessionConfigurationSupported(configuration(SessionConfiguration.SESSION_REGULAR, all, unused -> {}))) return null;
      } catch (UnsupportedOperationException untold) {
        // This camera can't say: trying is how to know.
      }
      Range<Integer> best = rates.get(rate);
      for (Range<Integer> range : rates) if (highSpeed.contains(best) && !highSpeed.contains(range)) best = range;
      Range<Integer> fpsRange = best;
      CompletableFuture<CameraCaptureSession> running = new CompletableFuture<>();
      handler.post(() -> {
        if (photographing) stepped(watcher == null ? "until another was asked for" : "a size that gave no photo");
        else {
          steps.clear();
          steppedAt = System.nanoTime();
        }
        photographing = true;
        watcher = frames;
        try {
          configure(SessionConfiguration.SESSION_REGULAR, all, requestAt(fpsRange), session -> {
            stepped("its session");
            try {
              if (session != null) run(session, fpsRange);
              running.complete(session);
            } catch (Exception e) {
              running.completeExceptionally(e);
            }
          });
        } catch (Exception e) {
          running.completeExceptionally(e);
        }
      });
      return Still.within(running, deadline);
    }

    /** Framed and exposed as the streams are, and with every one of their session keys: one that differs may have the camera service stop and configure the session again for the photo, and once more for the next frame. */
    @Override
    public CaptureRequest.Builder still(long deadline) throws Exception {
      FutureTask<CaptureRequest.Builder> made = new FutureTask<>(() -> {
        CaptureRequest.Builder still = device.createCaptureRequest(CameraDevice.TEMPLATE_STILL_CAPTURE);
        controls.apply(still);
        List<CaptureRequest.Key<?>> keys = characteristics.getAvailableSessionKeys();
        if (keys != null) for (CaptureRequest.Key<?> key : keys) copy(key, request, still);
        stepped("exposure and focus");
        return still;
      });
      handler.post(made);
      return Still.within(made, deadline);
    }

    private static <T> void copy(CaptureRequest.Key<T> key, CaptureRequest.Builder from, CaptureRequest.Builder to) {
      to.set(key, from.get(key));
    }

    /** Gives the streams their own session back, if a photo's took its place. */
    @Override
    public void resume() {
      handler.post(() -> {
        if (watcher == null) return;
        watcher = null;
        stepped("the picture");
        try {
          configure(streamsType, streams, requestAt(rates.get(rate)), session -> {
            stepped("the streams' session");
            try {
              if (session == null) throw new IllegalStateException("the camera wouldn't configure them again");
              run(session, rates.get(rate));
            } catch (Exception e) {
              fail(1, "camera " + id + " didn't go back to its streams after a photo (" + e + "); starting it again");
            }
          });
        } catch (Exception e) {
          fail(1, "camera " + id + " didn't go back to its streams after a photo (" + e + "); starting it again");
        }
      });
    }
  }

  /** One stream: a camera or lens, its encoder, its socket. */
  private static final class Output {
    final String name;
    final Lens lens;
    final Device device;
    final String socketName;
    private Encoder encoder;
    /** Held for the camera's life: once unreachable, its SurfaceTexture is collected and the camera's frames stop (happened). */
    private GlRelay relay;
    /** This lens's outputs inside the bound, largest first: the bound's aspect ratio when any matches, else every one. */
    private final List<Size> sizes = new ArrayList<>();
    private int size;
    /** Clockwise quarter turns the picture takes to stand upright. */
    private int turns;
    private boolean bootClock;

    Output(String name, Lens lens, Device device, String scid) {
      this.name = name;
      this.lens = lens;
      this.device = device;
      this.socketName = "hwio_" + scid + "_" + name;
    }

    private CameraCharacteristics own(CameraManager manager) throws Exception {
      return lens.physical == null ? device.characteristics : manager.getCameraCharacteristics(lens.physical);
    }

    void chooseSizes(CameraManager manager, int maxLong, int maxShort) throws Exception {
      CameraCharacteristics characteristics = own(manager);
      Integer source = characteristics.get(CameraCharacteristics.SENSOR_INFO_TIMESTAMP_SOURCE);
      bootClock = source != null && source == CameraCharacteristics.SENSOR_INFO_TIMESTAMP_SOURCE_REALTIME;
      map = characteristics.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP);
      Size[] offered = map.getOutputSizes(SurfaceTexture.class);
      // A bound of the largest int both ways is `max`: no shape preferred, so a 4:3 sensor's full frame isn't passed over for a 16:9 crop.
      boolean anyShape = maxLong == Integer.MAX_VALUE && maxShort == Integer.MAX_VALUE;
      for (boolean sameAspect : anyShape ? new boolean[] {false} : new boolean[] {true, false}) {
        for (Size candidate : offered) {
          int w = Math.max(candidate.getWidth(), candidate.getHeight()), h = Math.min(candidate.getWidth(), candidate.getHeight());
          if (w <= maxLong && h <= maxShort && (!sameAspect || (long) w * maxShort == (long) h * maxLong)) sizes.add(candidate);
        }
        if (!sizes.isEmpty()) break;
      }
      if (sizes.isEmpty()) fail(EXIT_UNSUPPORTED, name + " camera has no output within " + maxLong + "x" + maxShort + "; it offers " + Arrays.toString(offered));
      sizes.sort((x, y) -> Long.compare((long) y.getWidth() * y.getHeight(), (long) x.getWidth() * x.getHeight()));
      sensorOrientation = characteristics.get(CameraCharacteristics.SENSOR_ORIENTATION);
    }

    private int sensorOrientation;
    private android.hardware.camera2.params.StreamConfigurationMap map;

    /** The fastest this lens streams its chosen size, from the camera's own minimum frame duration for it, rounded (33,366,666 ns is 30), or its high-speed mode's ({@link Device#highSpeedRates}); unbounded where it reports none. */
    int fastest() {
      long frame = map.getOutputMinFrameDuration(SurfaceTexture.class, size());
      int ordinary = frame > 0 ? (int) Math.min(Integer.MAX_VALUE, Math.round(1e9 / frame)) : Integer.MAX_VALUE;
      for (Range<Integer> range : device.highSpeedRates()) ordinary = Math.max(ordinary, range.getUpper());
      return ordinary;
    }

    /** Takes the next size down; false at the smallest. */
    boolean smaller() {
      if (size + 1 == sizes.size()) return false;
      size++;
      return true;
    }

    /** Stands the picture upright for a phone turned {@code rotation} quarter turns counterclockwise from portrait. */
    void turn(int rotation) {
      turns = HwioServer.turns(lens, sensorOrientation, rotation);
    }

    int fps() {
      return device.fps();
    }

    Size size() {
      return sizes.get(size);
    }

    int turns() {
      return turns;
    }

    /** What the encoder takes: the camera's size, upright. */
    Size encoded() {
      Size at = size();
      return turns % 2 == 0 ? at : new Size(at.getHeight(), at.getWidth());
    }

    /** Every size this lens offers within the bound, largest first, as {@code <W>x<H>,…}: the ladder hwio steps down and climbs back. */
    String sizeList() {
      List<String> all = new ArrayList<>();
      for (Size at : sizes) all.add(at.getWidth() + "x" + at.getHeight());
      return String.join(",", all);
    }

    /** Share of the encoder this stream takes ({@link HwioServer#load}). */
    double load(MediaCodecInfo.VideoCapabilities encoder) {
      Size at = encoded();
      return HwioServer.load(encoder, at.getWidth(), at.getHeight(), fps());
    }

    /** One step down, frame rate (its whole camera's) or size first; false once at the lowest of both. */
    boolean stepDown(boolean fpsFirst) {
      if ((fpsFirst || size + 1 == sizes.size()) && device.slowDown()) return true;
      return smaller();
    }

    /** Picks the route ({@link #startRelay}) and starts the encoder for it at the chosen size and rate. */
    void prepare(int bitrate) throws Exception {
      needs = turns != 0 ? "turn" : bootClock && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU ? null : "clock";
      straight = needs == null && (device.relay.equals("off") || device.relay.equals("auto") && device.outputs.size() == 1);
      encoder = new Encoder(name, socketName, encoded(), fps(), bitrate, device.rateList(), sizeList(), device.dynamicRange, !straight);
    }

    /** What keeps this stream off the straight route, null for nothing: a {@code turn}, or a {@code clock} the camera can't be told. */
    private String needs;
    /** Whether the camera draws straight into the encoder. */
    private boolean straight;

    /** Whether {@link #startRelay} sent the camera straight into the encoder. */
    boolean direct() {
      return relay == null;
    }

    /**
     * The surface the camera draws into, by the route {@link #prepare} picked: the encoder itself where the relay is off, or auto with a lone stream, and the stream needs no turn, else the relay that turns its frames upright onto it.
     * - Straight to the encoder there's no GPU pass, and the camera tags its buffers for video: on a Pixel 4 XL its service stops growing (tele 720p60: 245 kB/s through the relay, flat direct)
     * - {@code relay=auto} goes direct only for a lone stream: two lenses straight to encoders fell to 2.5 fps on a Pixel 4 XL at 60 (720p or 1080p; 60 through the relay, 30 direct at 30) and gained nothing on a 5a, 7 Pro or 10 Pro XL
     * - Direct, the encoder stamps frames with the camera's clock, which a camera moves to the monotonic one for an encoder unless told the boot clock ({@code OutputConfiguration.TIMESTAMP_BASE_DEFAULT}, API 33 to set): only a boot-clock camera on API 33 or later goes direct
     * - Prints {@code <name> path=<direct|relay>[ needs=<turn|clock>]} ({@code SERVER.path} in core.ts): the route taken, and what keeps a relay from being skipped
     */
    Surface startRelay() throws InterruptedException {
      if (straight) {
        System.out.println(name + " path=direct");
        return encoder.surface;
      }
      System.out.println(name + " path=relay" + (needs == null ? "" : " needs=" + needs));
      relay = new GlRelay(encoder.surface, size(), turns, bootClock, name, 0, device.dynamicRange);
      return relay.input();
    }
  }

  /** One picture stream's encoder ({@link #mime}) and socket: frames drawn on {@link #surface}, stamped on the boot clock, go out as MPEG-TS on {@code socketName} to every viewer. */
  static final class Encoder {
    final Surface surface;
    private final String name;
    private final MediaCodec codec;
    private final Endpoint endpoint;
    private final LinkRate link;
    private final TsMuxer muxer = TsMuxer.video();
    private byte[] codecConfig = new byte[0];

    /** Configures and starts an encoder for {@code size} at {@code fps}, after printing the stream's {@code <name> <W>x<H> <fps>fps <n>Mbps rates=<rates> sizes=<sizes>} line ({@code SERVER.chosen} in core.ts). A bitrate of 0 scales with the pixel rate. An encoder that won't configure or start at this size and rate, or fails while running, exits {@link HwioServer#EXIT_OVERLOADED}. */
    Encoder(String name, String socketName, Size size, int fps, int bitrate, String rates, String sizes, DynamicRange dynamicRange, boolean drawn) throws IOException {
      this.name = name;
      int width = size.getWidth(), height = size.getHeight();
      // 4 Mbit/s at 1080p30, scaled by pixels and the square root of the rate (frames closer in time cost fewer bits each). adb over Wi-Fi is stop-and-wait, so its rate is the ceiling: the Pixel 5a's carried 9.4 Mbit/s, and 1080p60 at 16 fell to 19 fps with seconds of lag where 4 held 60 fps (measured); the Pixel 7 Pro's carried 28.
      int scaled = (int) Math.min(Integer.MAX_VALUE, width * height / (1920.0 * 1080) * Math.sqrt(fps / 30.0) * 4_000_000);
      if (bitrate == 0) bitrate = scaled;
      codec = MediaCodec.createEncoderByType(mime);
      // The encoder's own range bounds any bitrate asked, so `max` (Integer.MAX_VALUE) is its ceiling.
      Range<Integer> range = codec.getCodecInfo().getCapabilitiesForType(mime).getVideoCapabilities().getBitrateRange();
      if (!range.contains(bitrate) && bitrate != Integer.MAX_VALUE)
        System.err.println(name + " " + bitrate / 1_000_000.0 + " Mbit/s is outside the encoder's " + range + " bits/s; using its nearest");
      bitrate = range.clamp(bitrate);
      int start = range.clamp(Math.min(bitrate, scaled));
      link = new LinkRate(name, codec, bitrate, start, range.getLower());
      System.out.println(name + " " + width + "x" + height + " " + fps + "fps " + bitrate / 1_000_000 + "Mbps rates=" + rates + " sizes=" + sizes);

      MediaFormat format = MediaFormat.createVideoFormat(mime, width, height);
      format.setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface);
      format.setInteger(MediaFormat.KEY_BIT_RATE, start);
      // Constant bitrate where the encoder offers it, so it spends what LinkRate sets: left in its default mode, the Pixel 4 XL's held ~4 Mbit/s at 1080p30 whether asked for 1 or 4, where CBR held 1.0 (measured).
      if (codec.getCodecInfo().getCapabilitiesForType(mime).getEncoderCapabilities().isBitrateModeSupported(MediaCodecInfo.EncoderCapabilities.BITRATE_MODE_CBR))
        format.setInteger(MediaFormat.KEY_BITRATE_MODE, MediaCodecInfo.EncoderCapabilities.BITRATE_MODE_CBR);
      format.setInteger(MediaFormat.KEY_FRAME_RATE, fps);
      // The rate frames arrive in real time, so an encoder clocks up for 120 or 240 rather than sizing itself for a recording's 30.
      format.setInteger(MediaFormat.KEY_OPERATING_RATE, fps);
      // A joining client asks for a keyframe, so the interval only bounds recovery from a lost packet.
      format.setFloat(MediaFormat.KEY_I_FRAME_INTERVAL, 2);
      format.setInteger(MediaFormat.KEY_PRIORITY, 0);
      // Live view, not a recording: no B-frames to wait on, and an encoder that hands each frame out as soon as it's done.
      format.setInteger(MediaFormat.KEY_MAX_B_FRAMES, 0);
      format.setInteger(MediaFormat.KEY_LATENCY, 1);
      if (dynamicRange != DynamicRange.STANDARD) {
        format.setInteger(MediaFormat.KEY_COLOR_STANDARD, MediaFormat.COLOR_STANDARD_BT2020);
        format.setInteger(MediaFormat.KEY_COLOR_TRANSFER, dynamicRange.transfer);
        // Drawn by the GPU, a 10-bit picture reaches the encoder as full-range YUV whatever range it's asked (Pixel 7 Pro: luma 39–1023 asked limited, measured), so its stream says so; the camera's own is limited.
        format.setInteger(MediaFormat.KEY_COLOR_RANGE, drawn ? MediaFormat.COLOR_RANGE_FULL : MediaFormat.COLOR_RANGE_LIMITED);
      }
      try {
        configure(codec, format, dynamicRange);
        surface = codec.createInputSurface();
        codec.start();
      } catch (RuntimeException e) {
        fail(EXIT_OVERLOADED, name + " encoder wouldn't start at " + width + "x" + height + " " + fps + " fps: " + e);
        throw e;
      }
      endpoint = new Endpoint(socketName, name, fps, this::requestKeyframe, link::behind);
      startThread("drain-" + name, this::drain);
    }

    /** H.264 profiles every decoder hwio feeds (OBS, WebCodecs) plays, best first: High's CABAC and 8x8 transform cost no latency without B-frames. Left unasked, the Pixel 4 XL's encoder chose Baseline (measured). */
    private static final int[] AVC_PROFILES = {
      MediaCodecInfo.CodecProfileLevel.AVCProfileHigh, MediaCodecInfo.CodecProfileLevel.AVCProfileMain, MediaCodecInfo.CodecProfileLevel.AVCProfileBaseline,
    };
    /** HEVC's for an 8-bit picture: Main; a 10-bit one asks its own profile ({@link DynamicRange#hevcProfile}). Its own list, as the two codecs' profile numbers overlap (HEVC Main 10 is AVC Main's 2). */
    private static final int[] HEVC_PROFILES = {MediaCodecInfo.CodecProfileLevel.HEVCProfileMain};

    /** Configures {@code codec} at the best of its codec's profiles ({@link #AVC_PROFILES}, {@link #HEVC_PROFILES}, or the 10-bit one {@code dynamicRange} needs) it reports, at the highest level it reports for it; one that refuses an 8-bit profile is configured at its own default, and a 10-bit one throws, as its default would encode 8 bits. */
    private static void configure(MediaCodec codec, MediaFormat format, DynamicRange dynamicRange) {
      MediaCodecInfo.CodecProfileLevel[] offered = codec.getCodecInfo().getCapabilitiesForType(mime).profileLevels;
      boolean tenBit = dynamicRange != DynamicRange.STANDARD;
      for (int profile : tenBit ? new int[] {dynamicRange.hevcProfile} : mime.equals(MediaFormat.MIMETYPE_VIDEO_HEVC) ? HEVC_PROFILES : AVC_PROFILES) {
        int level = 0;
        for (MediaCodecInfo.CodecProfileLevel one : offered) if (one.profile == profile) level = Math.max(level, one.level);
        if (level == 0) continue;
        MediaFormat asked = new MediaFormat(format);
        asked.setInteger(MediaFormat.KEY_PROFILE, profile);
        asked.setInteger(MediaFormat.KEY_LEVEL, level);
        try {
          codec.configure(asked, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
          return;
        } catch (RuntimeException refused) {
          codec.reset();
          if (tenBit) throw refused;
        }
      }
      if (tenBit) throw new IllegalStateException("the encoder doesn't offer " + dynamicRange.name + "'s HEVC profile");
      codec.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
    }

    private void requestKeyframe() {
      Bundle sync = new Bundle();
      sync.putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0);
      codec.setParameters(sync);
    }

    private void drain() {
      MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
      while (true) {
        byte[] data;
        try {
          int index = codec.dequeueOutputBuffer(info, -1);
          if (index < 0) continue;
          data = new byte[info.size];
          codec.getOutputBuffer(index).get(data);
          codec.releaseOutputBuffer(index, false);
        } catch (IllegalStateException e) {
          fail(EXIT_OVERLOADED, name + " encoder failed while running: " + e);
          return;
        }
        if ((info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0) {
          codecConfig = data;
          continue;
        }
        boolean key = (info.flags & MediaCodec.BUFFER_FLAG_KEY_FRAME) != 0;
        if (endpoint.wants(key)) endpoint.send(muxer.frame(data, key ? codecConfig : null, info.presentationTimeUs, key), key);
        link.check(endpoint, key ? 0 : data.length);
      }
    }
  }

  /**
   * Holds an encoder's bitrate to what its viewer's link carries, changed live with no restart: the bitrate asked is a ceiling, so a link that can't carry it costs bits per frame, never frames. Without it, 4K30 at the encoder's ceiling over adb on Wi-Fi arrived at 15 fps on the Pixel 4 XL (73 of 160 Mbit/s carried) and 10 Pro XL (56 of 240), and 9.5 on the 5a (31 of 100); the 7 Pro's link carried all 124 (measured).
   * It starts no higher than the size's auto bitrate, which every link measured carried, and climbs from there: starting at a 240 Mbit/s ceiling overflowed the Pixel 10 Pro XL's queue before the first reading. Read each second from how long the viewer's writer spent blocked on the link: near all of it, the link is full, and the bitrate drops below what it carried so the queue drains; little of it, the bitrate climbs toward the ceiling, fast up to the last rate the link was full at and slowly past it, probing for more. A queue that overflows halves it at once.
   * - A second can halve it once: 30 halvings in 8 s reached 1 bit/s, far under the encoder's smallest frames, with nothing learned of the link on the way (measured, Android 17's software encoder).
   * - Below the last rate the link was full at, a roomy second raises it by what its reading leaves room for, up to double, from what the encoder makes: at 10% a second from the bitrate asked, a Pixel 10 Pro XL whose link froze 35 s sent 30 kbit/s of its 2 Mbit/s until 70 s after it thawed; so, it never fell under 1.4 Mbit/s (3 runs; 1 before). At 4K30 over Wi-Fi it reaches the 103 Mbit/s the link carries in 6 s, not 28, and holds it as steadily (measured).
   */
  static final class LinkRate {
    private static final long WINDOW_NS = 1_000_000_000L;
    /** Share of a second spent writing above which the link is full; also the share of what it carried the bitrate drops to, leaving the rest to drain the queue. */
    private static final double FULL = 0.9;
    /** Share of a second spent writing below which the link has room to climb into. */
    private static final double ROOMY = 0.5;
    /** The most a roomy second raises the bitrate below the last rate the link was full at: there it rises to where its reading says the writer is busy a {@code ROOMY} share, one second's reading trusted for no more than double. */
    private static final double CLIMB_MOST = 2;
    /** How much a roomy second raises it past that rate: a link that has more room finds it within a minute, one that hasn't overflows rarely. */
    private static final double PROBE = 1.02;
    private final String name;
    private final MediaCodec codec;
    private final int ceiling;
    private final int floor;
    private int bitrate;
    /** The bits/s the link last carried when full: none yet. */
    private double full = Double.POSITIVE_INFINITY;
    /** The bits/s the encoder made over the last second, and its bytes since: keyframes aside, as each overflow asks for one, seven times a second's other frames at the lowest bitrates (measured). */
    private double made;
    private long making;
    private long checked = System.nanoTime();
    private boolean told;

    LinkRate(String name, MediaCodec codec, int ceiling, int start, int floor) {
      this.name = name;
      this.codec = codec;
      this.ceiling = ceiling;
      this.floor = floor;
      this.bitrate = start;
      this.made = start;
    }

    /** A viewer's queue overflowed, or its frames arrive queued downstream: the link fell a quarter second behind. */
    synchronized void behind() {
      full = Math.min(full, bitrate);
      set(bitrate / 2, -1);
    }

    /** Once a second: lowers the bitrate under a full link, raises it toward the ceiling under a roomy one. */
    synchronized void check(Endpoint endpoint, int frameBytes) {
      making += frameBytes;
      long now = System.nanoTime();
      if (now - checked < WINDOW_NS) return;
      double[] load = endpoint.load(now - checked);
      made = making * 8e9 / (now - checked);
      making = 0;
      checked = now;
      if (load == null) return;
      if (load[0] >= FULL) {
        full = load[1];
        set((int) Math.min(bitrate, load[1] * FULL), load[1]);
      } else if (load[0] < ROOMY && bitrate < ceiling) {
        // Roomy past where it was full by the margin it keeps below a full link: the link has outgrown that reading, as after a stall, where it carried next to nothing.
        if (bitrate * FULL > full) full = Double.POSITIVE_INFINITY;
        boolean climbing = bitrate < full * FULL;
        // Under what the encoder makes anyway, a bitrate asks nothing of it: a climb starts from what it makes.
        double from = climbing ? Math.max(bitrate, made) : bitrate;
        // Rounded up: rounded down, a climb from under 10 bits/s lands where it stood, for good.
        set((int) Math.min(ceiling, Math.ceil(from * (climbing ? Math.min(CLIMB_MOST, ROOMY / load[0]) : PROBE))), -1);
      }
    }

    private void set(int target, double carried) {
      // No lower than half what the encoder made in the last second: it has yet to show what the last cut did, and under its smallest frames a cut changes nothing it sends.
      if (target < bitrate) target = (int) Math.min(bitrate, Math.max(target, made / 2));
      target = Math.max(floor, target);
      if (target == bitrate) return;
      if (target < bitrate && !told) {
        told = true;
        System.err.printf("%s's link carries less than the %d Mbit/s asked%s: its bitrate follows the link from here%n",
            name, ceiling / 1_000_000, carried < 0 ? "" : String.format(" (%.0f)", carried / 1e6));
      }
      bitrate = target;
      Bundle change = new Bundle();
      change.putInt(MediaCodec.PARAMETER_KEY_VIDEO_BITRATE, bitrate);
      codec.setParameters(change);
    }
  }


  static void startThread(String name, Runnable body) {
    Thread thread = new Thread(body, name);
    thread.setDaemon(true);
    thread.start();
  }

  /** One stream's abstract socket and its viewers, any number: a second reader (another session, a probe) joins rather than cutting the first off. Never blocks the encoder: frames go to each viewer's queue, and a viewer that joins or falls behind skips to the next frame it can start on, which {@code restart} asks the encoder for (a keyframe for video). */
  static final class Endpoint {
    private final String name;
    private final Runnable restart;
    /** Runs when a viewer's queue overflows ({@link LinkRate#behind}). */
    private final Runnable behind;
    private final List<Client> clients = new java.util.concurrent.CopyOnWriteArrayList<>();
    private final int queueFrames;

    /** {@code perSecond}: frames the stream sends a second, which sizes each viewer's queue in time. */
    Endpoint(String socketName, String name, double perSecond, Runnable restart, Runnable behind) throws IOException {
      this.name = name;
      this.restart = restart;
      this.behind = behind;
      this.queueFrames = Math.max(1, (int) Math.ceil(perSecond * Client.QUEUE_SECONDS));
      LocalServerSocket server = new LocalServerSocket(socketName);
      startThread("accept-" + name, () -> accept(server));
    }

    private void accept(LocalServerSocket server) {
      while (true) {
        try {
          clients.add(new Client(server.accept(), name, queueFrames));
          restart.run();
        } catch (IOException e) {
          fail(1, name + " socket failed: " + e);
        }
      }
    }

    /** Whether a frame is worth muxing: someone is watching, and it can start on this one if it must. */
    boolean wants(boolean start) {
      for (Client client : clients) if (!client.closed && (start || !client.needsKeyframe)) return true;
      return false;
    }

    /** Sends `packet` to every viewer that can take it: one waiting for a keyframe skips ahead to the next `start`. */
    void send(byte[] packet, boolean start) {
      for (Client client : clients) {
        if (client.closed) {
          clients.remove(client);
          continue;
        }
        if (client.needsKeyframe && !start) continue;
        if (client.offer(packet)) client.needsKeyframe = false;
        else if (!client.needsKeyframe) {
          client.needsKeyframe = true;
          behind.run();
          restart.run();
        }
      }
    }

    /** The busiest viewer still moving bytes over the last {@code elapsedNs}: its share of the time spent writing and the bits/s it carried; null with none. A viewer that stopped reading moves nothing, so it never drags the rest down. */
    double[] load(long elapsedNs) {
      double[] busiest = null;
      for (Client client : clients) {
        long busy = client.busyNs.getAndSet(0), bytes = client.sentBytes.getAndSet(0);
        if (client.closed || bytes == 0) continue;
        double share = (double) busy / elapsedNs;
        if (busiest == null || share > busiest[0]) busiest = new double[] {share, bytes * 8e9 / elapsedNs};
      }
      return busiest;
    }
  }

  /** One of the phone's sounds, an {@code AudioRecord} source, as AAC-LC in MPEG-TS on {@code hwio_<scid>_<name>}: 48 kHz at 128 kbps a channel, read 1024 samples (one AAC frame, 21 ms) at a time so nothing waits on a larger encoder buffer. A frame carrying PAT and PMT every half second is where a new viewer starts. */
  static final class Audio {
    private static final int RATE = 48_000;
    private static final int FRAME_SAMPLES = 1024;
    private static final int START_EVERY = 24;
    private final TsMuxer muxer = TsMuxer.audio();
    private final String name;
    private final int source, channels, sampleBytes;
    private final Endpoint endpoint;
    private MediaCodec codec;
    private AudioRecord record;
    private long frames;
    /** Frames read so far: where the next read starts on the recording's own frame count. */
    private long framesRead;
    private final AudioTimestamp stamp = new AudioTimestamp();

    Audio(String scid, String name, int source, int channels) throws IOException {
      this.name = name;
      this.source = source;
      this.channels = channels;
      sampleBytes = 2 * channels;
      endpoint = new Endpoint("hwio_" + scid + "_" + name, name, RATE / (double) FRAME_SAMPLES, () -> {}, () -> {});
    }

    void start() throws Exception {
      int mask = channels == 1 ? AudioFormat.CHANNEL_IN_MONO : AudioFormat.CHANNEL_IN_STEREO;
      int frameBytes = FRAME_SAMPLES * sampleBytes;
      int bitrate = 128_000 * channels;
      AudioRecord.Builder builder = new AudioRecord.Builder()
          .setAudioSource(source)
          .setAudioFormat(new AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT).setSampleRate(RATE)
              .setChannelMask(mask).build())
          .setBufferSizeInBytes(Math.max(8 * frameBytes,
              AudioRecord.getMinBufferSize(RATE, mask, AudioFormat.ENCODING_PCM_16BIT)));
      try {
        // Android 12+ attributes the recording to a context; scrcpy's stands in for the shell package.
        if (Build.VERSION.SDK_INT >= 31)
          builder.setContext((Context) Class.forName("com.genymobile.scrcpy.FakeContext").getMethod("get").invoke(null));
        record = builder.build();
      } catch (ReflectiveOperationException | RuntimeException e) {
        // build() throws, never returns an uninitialized recorder, when the phone can't make one for this source (AOSP AudioRecord.Builder.build()).
        fail(EXIT_UNSUPPORTED, name + " unavailable: this phone can't record it (" + e + ")");
      }
      if (record.getState() != AudioRecord.STATE_INITIALIZED) fail(EXIT_UNSUPPORTED, name + " unavailable: AudioRecord did not initialize");
      MediaFormat format = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_AAC, RATE, channels);
      format.setInteger(MediaFormat.KEY_AAC_PROFILE, MediaCodecInfo.CodecProfileLevel.AACObjectLC);
      format.setInteger(MediaFormat.KEY_BIT_RATE, bitrate);
      format.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, frameBytes);
      codec = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_AAC);
      codec.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
      codec.start();
      record.startRecording();
      if (record.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING) fail(1, name + " busy: another app holds it");
      System.out.println(name + " " + RATE + "Hz " + bitrate / 1000 + "kbps");
      startThread("record-" + name, this::record);
      startThread("drain-" + name, this::drain);
    }

    private void record() {
      while (true) {
        int index = codec.dequeueInputBuffer(-1);
        if (index < 0) continue;
        ByteBuffer input = codec.getInputBuffer(index);
        int read = record.read(input, Math.min(FRAME_SAMPLES * sampleBytes, input.remaining()));
        if (read < 0) fail(1, name + " read failed: " + read);
        codec.queueInputBuffer(index, 0, read, heardUs(read / sampleBytes), 0);
        framesRead += read / sampleBytes;
      }
    }

    /** When the first of the {@code count} frames just read was heard, on the boot clock the cameras stamp with: the recording's own timestamp of a frame it captured, which counts the input latency a read-time stamp would miss; the read's end less its length when the device gives none. */
    private long heardUs(int count) {
      if (record.getTimestamp(stamp, AudioTimestamp.TIMEBASE_BOOTTIME) == AudioRecord.SUCCESS)
        return (stamp.nanoTime + (framesRead - stamp.framePosition) * 1_000_000_000L / RATE) / 1000;
      return android.os.SystemClock.elapsedRealtimeNanos() / 1000 - count * 1_000_000L / RATE;
    }

    private void drain() {
      MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
      while (true) {
        int index = codec.dequeueOutputBuffer(info, -1);
        if (index < 0) continue;
        byte[] data = new byte[info.size];
        codec.getOutputBuffer(index).get(data);
        codec.releaseOutputBuffer(index, false);
        if ((info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0 || data.length == 0) continue;
        boolean start = frames++ % START_EVERY == 0;
        if (endpoint.wants(start)) endpoint.send(muxer.frame(adts(data), null, info.presentationTimeUs, start), start);
      }
    }

    /** The 7-byte ADTS header that makes a raw AAC-LC frame self-describing: profile LC, 48 kHz, its channels. */
    private byte[] adts(byte[] frame) {
      int length = frame.length + 7;
      byte[] out = new byte[length];
      out[0] = (byte) 0xFF;
      out[1] = (byte) 0xF1;
      out[2] = (byte) ((1 << 6) | (3 << 2));
      out[3] = (byte) ((channels << 6) | (length >> 11));
      out[4] = (byte) (length >> 3);
      out[5] = (byte) (((length & 7) << 5) | 0x1F);
      out[6] = (byte) 0xFC;
      System.arraycopy(frame, 0, out, 7, frame.length);
      return out;
    }
  }

  /** One viewer: its own writer thread drains a short queue, so a viewer that stops reading (a dead adb forward, measured: it left the encoder thread blocked in a socket write, and every later viewer got nothing) only ever stalls itself. */
  static final class Client {
    /** How far behind a slow viewer may fall before it skips ahead, in time so every rate holds the same lag: a quarter second. */
    static final double QUEUE_SECONDS = 0.25;
    private final LocalSocket socket;
    private final ArrayBlockingQueue<byte[]> queue;
    volatile boolean needsKeyframe = true;
    volatile boolean closed;
    /** Time spent in writes and bytes written since {@link Endpoint#load} last read them. */
    final java.util.concurrent.atomic.AtomicLong busyNs = new java.util.concurrent.atomic.AtomicLong(), sentBytes = new java.util.concurrent.atomic.AtomicLong();

    Client(LocalSocket socket, String facing, int frames) {
      this.socket = socket;
      this.queue = new ArrayBlockingQueue<>(frames);
      Thread writer = new Thread(this::write, "send-" + facing);
      writer.setDaemon(true);
      writer.start();
    }

    boolean offer(byte[] frame) {
      return !closed && queue.offer(frame);
    }

    private void write() {
      try {
        OutputStream out = socket.getOutputStream();
        while (!closed) {
          byte[] frame = queue.take();
          long start = System.nanoTime();
          out.write(frame);
          out.flush();
          busyNs.addAndGet(System.nanoTime() - start);
          sentBytes.addAndGet(frame.length);
        }
      } catch (IOException | InterruptedException ignored) {
      }
      close();
    }

    void close() {
      closed = true;
      try {
        socket.shutdownOutput();
      } catch (IOException ignored) {
      }
      try {
        socket.close();
      } catch (IOException ignored) {
      }
    }
  }

  /** Copies camera frames onto the encoder's input surface through a GL texture, turned upright on the way. A camera stream feeding an encoder directly is a video recording to the camera HAL, which held each frame back ~450 ms there (Pixel 5a, measured: the same request reached a CPU reader in 65 ms); a texture consumer isn't, and the copy costs one GPU blit per frame. */
  static final class GlRelay implements SurfaceTexture.OnFrameAvailableListener {
    private static final String VERTEX = "attribute vec4 pos; attribute vec4 tex; uniform mat4 transform; varying vec2 uv;"
        + " void main() { gl_Position = pos; uv = (transform * tex).xy; }";
    private static final String FRAGMENT = "#extension GL_OES_EGL_image_external : require\n precision mediump float;"
        + " varying vec2 uv; uniform samplerExternalOES frame; void main() { gl_FragColor = texture2D(frame, uv); }";
    private static final float[] QUAD = {-1, -1, 0, 0, 1, -1, 1, 0, -1, 1, 0, 1, 1, 1, 1, 1};
    private final Size camera;
    private final int turns;
    /** Which clock the camera's frames are on: its claim until a frame shows otherwise ({@link #stampOf}). */
    private boolean bootClock;
    private boolean clockDecided;
    private final String facing;
    /** Buffer rows run top-down and GL's texture rows bottom-up. The texture's own transform also turns the frame to the sensor's orientation for a screen, which the direct camera-to-encoder stream never did; turning is ours to choose. */
    private static final float[] FLIP = {1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1, 0, 0, 1, 0, 1};
    private EGLDisplay display;
    private EGLSurface eglSurface;
    private SurfaceTexture texture;
    private Surface input;
    /** Nanoseconds between frames when paced, else 0. */
    private final long intervalNs;
    private final Handler handler;
    private long lastDrawNs;
    private long lastStamp;
    private final Runnable repeat = () -> draw(SystemClock.elapsedRealtimeNanos());

    /**
     * {@code turns}: clockwise quarter turns from the camera's buffer to the encoder's. {@code bootClock}: the camera already stamps frames on the boot clock (SENSOR_INFO_TIMESTAMP_SOURCE_REALTIME, every Pixel measured); else they move onto it.
     * - {@code paceFps} above 0 sends exactly that rate, stamped as drawn: a frame coming sooner waits for its turn, and with none new the last goes again, so a source that only draws on change (a screen) never reads as stalled. 0 draws each frame as it comes.
     */
    GlRelay(Surface encoder, Size camera, int turns, boolean bootClock, String facing, int paceFps, DynamicRange dynamicRange) throws InterruptedException {
      this.camera = camera;
      this.turns = turns;
      this.bootClock = bootClock;
      this.facing = facing;
      intervalNs = paceFps > 0 ? 1_000_000_000L / paceFps : 0;
      HandlerThread thread = new HandlerThread("gl-" + facing);
      thread.start();
      handler = new Handler(thread.getLooper());
      CountDownLatch ready = new CountDownLatch(1);
      handler.post(() -> {
        setUp(encoder, handler, dynamicRange);
        ready.countDown();
      });
      ready.await();
    }

    Surface input() {
      return input;
    }

    /** Sets up GL on {@code encoder}: 8 bits a channel, or for a 10-bit {@code dynamicRange} 10 bits written in its BT.2020 colorspace, which passes the camera's coded values through untouched; a GPU without that colorspace exits {@link HwioServer#EXIT_UNSUPPORTED}. */
    private void setUp(Surface encoder, Handler handler, DynamicRange dynamicRange) {
      display = EGL14.eglGetDisplay(EGL14.EGL_DEFAULT_DISPLAY);
      int[] version = new int[2];
      EGL14.eglInitialize(display, version, 0, version, 1);
      boolean tenBit = dynamicRange != DynamicRange.STANDARD;
      String extensions = EGL14.eglQueryString(display, EGL14.EGL_EXTENSIONS);
      if (tenBit && (extensions == null || !Arrays.asList(extensions.split(" ")).contains(dynamicRange.eglExtension)))
        fail(EXIT_UNSUPPORTED, facing + ": this phone's GPU can't write " + dynamicRange.name + " (no " + dynamicRange.eglExtension + "), so it can't turn it upright; relay=off where no turn is needed, or dynamic-range=sdr");
      int channel = tenBit ? 10 : 8;
      EGLConfig[] configs = new EGLConfig[1];
      int[] count = new int[1];
      EGL14.eglChooseConfig(display, new int[] {EGL14.EGL_RED_SIZE, channel, EGL14.EGL_GREEN_SIZE, channel,
          EGL14.EGL_BLUE_SIZE, channel, EGL14.EGL_ALPHA_SIZE, tenBit ? 2 : 0, EGL14.EGL_RENDERABLE_TYPE, EGL14.EGL_OPENGL_ES2_BIT,
          // Recordable only matters to 8-bit encoder input; the Pixel 7 Pro's GPU offers no recordable 10-bit config, yet its 10-bit window surface feeds the encoder (measured), as CameraX's HDR renderer relies on too.
          EGLExt.EGL_RECORDABLE_ANDROID, tenBit ? javax.microedition.khronos.egl.EGL10.EGL_DONT_CARE : 1, EGL14.EGL_NONE}, 0, configs, 0, 1, count, 0);
      if (count[0] == 0) fail(EXIT_UNSUPPORTED, facing + ": this phone's GPU has no " + channel + "-bit surface for its encoder");
      EGLContext context = EGL14.eglCreateContext(display, configs[0], EGL14.EGL_NO_CONTEXT,
          new int[] {EGL14.EGL_CONTEXT_CLIENT_VERSION, 2, EGL14.EGL_NONE}, 0);
      eglSurface = EGL14.eglCreateWindowSurface(display, configs[0], encoder,
          tenBit ? new int[] {EGL15.EGL_GL_COLORSPACE, dynamicRange.eglColorspace, EGL14.EGL_NONE} : new int[] {EGL14.EGL_NONE}, 0);
      EGL14.eglMakeCurrent(display, eglSurface, eglSurface, context);
      int program = GLES20.glCreateProgram();
      GLES20.glAttachShader(program, shader(GLES20.GL_VERTEX_SHADER, VERTEX));
      GLES20.glAttachShader(program, shader(GLES20.GL_FRAGMENT_SHADER, FRAGMENT));
      GLES20.glLinkProgram(program);
      GLES20.glUseProgram(program);
      FloatBuffer quad = ByteBuffer.allocateDirect(QUAD.length * 4).order(ByteOrder.nativeOrder()).asFloatBuffer().put(QUAD);
      int pos = GLES20.glGetAttribLocation(program, "pos"), tex = GLES20.glGetAttribLocation(program, "tex");
      quad.position(0);
      GLES20.glVertexAttribPointer(pos, 2, GLES20.GL_FLOAT, false, 16, quad);
      quad.position(2);
      GLES20.glVertexAttribPointer(tex, 2, GLES20.GL_FLOAT, false, 16, quad);
      GLES20.glEnableVertexAttribArray(pos);
      GLES20.glEnableVertexAttribArray(tex);
      int[] name = new int[1];
      GLES20.glGenTextures(1, name, 0);
      GLES20.glBindTexture(0x8D65 /* GL_TEXTURE_EXTERNAL_OES */, name[0]);
      GLES20.glTexParameteri(0x8D65, GLES20.GL_TEXTURE_MIN_FILTER, GLES20.GL_LINEAR);
      GLES20.glTexParameteri(0x8D65, GLES20.GL_TEXTURE_MAG_FILTER, GLES20.GL_LINEAR);
      float[] turn = new float[16], transform = new float[16];
      Matrix.setIdentityM(turn, 0);
      Matrix.translateM(turn, 0, 0.5f, 0.5f, 0);
      Matrix.rotateM(turn, 0, turns * 90, 0, 0, 1);
      Matrix.translateM(turn, 0, -0.5f, -0.5f, 0);
      Matrix.multiplyMM(transform, 0, FLIP, 0, turn, 0);
      GLES20.glUniformMatrix4fv(GLES20.glGetUniformLocation(program, "transform"), 1, false, transform, 0);
      boolean sideways = turns % 2 == 1;
      GLES20.glViewport(0, 0, sideways ? camera.getHeight() : camera.getWidth(), sideways ? camera.getWidth() : camera.getHeight());
      texture = new SurfaceTexture(name[0]);
      texture.setDefaultBufferSize(camera.getWidth(), camera.getHeight());
      texture.setOnFrameAvailableListener(this, handler);
      input = new Surface(texture);
    }

    private static int shader(int type, String source) {
      int shader = GLES20.glCreateShader(type);
      GLES20.glShaderSource(shader, source);
      GLES20.glCompileShader(shader);
      return shader;
    }

    @Override
    public void onFrameAvailable(SurfaceTexture surfaceTexture) {
      texture.updateTexImage();
      if (intervalNs > 0) {
        if (SystemClock.elapsedRealtimeNanos() - lastDrawNs >= intervalNs) draw(SystemClock.elapsedRealtimeNanos());
        return;
      }
      draw(stampOf(texture.getTimestamp()));
    }

    /** The longest a frame may take from sensor to relay for its clock to be taken as the one it's stamped on: measured 116 to 300 ms across the phones, against the 131 s a Pixel 4 XL's monotonic stamps sit off the boot clock. */
    private static final long PLAUSIBLE_NS = 1_000_000_000L;

    /**
     * A camera frame's stamp on the boot clock. A camera's claimed clock can't be trusted (a Pixel 4 XL claims the boot clock and stamps on the monotonic one, 131 s apart and growing with every deep sleep), so the first frame decides: the claimed clock if it puts the frame within {@link #PLAUSIBLE_NS} before now, else the other if that does; neither leaves the claim standing for the next frame.
     */
    private long stampOf(long stamp) {
      long boot = SystemClock.elapsedRealtimeNanos(), monotonic = System.nanoTime();
      if (!clockDecided) {
        long claimed = bootClock ? boot : monotonic, other = bootClock ? monotonic : boot;
        boolean claimedFits = claimed - stamp >= 0 && claimed - stamp < PLAUSIBLE_NS;
        boolean otherFits = other - stamp >= 0 && other - stamp < PLAUSIBLE_NS;
        if (claimedFits || otherFits) {
          clockDecided = true;
          if (!claimedFits) {
            bootClock = !bootClock;
            System.err.println(facing + " stamps frames on the " + (bootClock ? "boot" : "monotonic") + " clock, not the " + (bootClock ? "monotonic" : "boot") + " clock it claims");
          }
        }
      }
      return bootClock ? stamp : stamp + boot - monotonic;
    }

    /** Draws the newest frame stamped {@code stamp} on the boot clock, never at or before the last; paced, it goes again one interval on unless a newer one is drawn first. */
    private void draw(long stamp) {
      lastStamp = Math.max(stamp, lastStamp + 1);
      GLES20.glDrawArrays(GLES20.GL_TRIANGLE_STRIP, 0, 4);
      EGLExt.eglPresentationTimeANDROID(display, eglSurface, lastStamp);
      EGL14.eglSwapBuffers(display, eglSurface);
      if (intervalNs == 0) return;
      lastDrawNs = SystemClock.elapsedRealtimeNanos();
      handler.removeCallbacks(repeat);
      // Rounded up, so a still source never sends faster than its encoder's configured rate.
      handler.postDelayed(repeat, (intervalNs + 999_999) / 1_000_000);
    }
  }

  /** Minimal MPEG-TS muxer for one elementary stream, H.264 or HEVC video or AAC (ADTS) audio: PAT and PMT before each frame a viewer can start on, PTS and PCR from the encoder's clock. */
  static final class TsMuxer {
    private static final int PMT_PID = 0x1000;
    /** Each video codec's access unit delimiter NAL (any picture type): H.264's (stream type 0x1B), HEVC's (0x24). */
    private static final byte[] AVC_DELIMITER = {0, 0, 0, 1, 9, (byte) 0xF0};
    private static final byte[] HEVC_DELIMITER = {0, 0, 0, 1, 0x46, 0x01, 0x50};
    private final int pid;
    private final int streamType;
    private final int streamId;

    private TsMuxer(int pid, int streamType, int streamId) {
      this.pid = pid;
      this.streamType = streamType;
      this.streamId = streamId;
    }

    static TsMuxer video() {
      return new TsMuxer(0x100, mime.equals(MediaFormat.MIMETYPE_VIDEO_HEVC) ? 0x24 : 0x1B, 0xE0);
    }

    static TsMuxer audio() {
      return new TsMuxer(0x101, 0x0F, 0xC0);
    }
    private int patCounter;
    private int pmtCounter;
    private int videoCounter;
    /** PTS and PCR are 33-bit counts of a 90 kHz clock: the phone's boot clock wraps through them every 26.5 h. */
    private static final long WRAP = 1L << 33;

    /** {@code ptsUs} is on the phone's boot clock, shared by every stream of the phone, so a camera and the mic muxed into one program play in sync with no offset to agree on. */
    byte[] frame(byte[] data, byte[] config, long ptsUs, boolean key) {
      long pts = ptsUs * 9 / 100 % WRAP;
      ByteArrayOutputStream out = new ByteArrayOutputStream(data.length + data.length / 8 + 1024);
      if (key) {
        psiPacket(out, 0, patCounter++, section(new byte[] {0x00, 0x01, (byte) 0xC1, 0, 0, 0x00, 0x01,
            (byte) (0xE0 | PMT_PID >> 8), (byte) PMT_PID}, 0x00));
        psiPacket(out, PMT_PID, pmtCounter++, section(new byte[] {0x00, 0x01, (byte) 0xC1, 0, 0,
            (byte) (0xE0 | pid >> 8), (byte) pid, (byte) 0xF0, 0,
            (byte) streamType, (byte) (0xE0 | pid >> 8), (byte) pid, (byte) 0xF0, 0}, 0x02));
      }
      ByteArrayOutputStream pes = new ByteArrayOutputStream(data.length + 64);
      pes.write(new byte[] {0, 0, 1, (byte) streamId, 0, 0, (byte) 0x80, (byte) 0x80, 5}, 0, 9);
      pes.write(new byte[] {(byte) (0x21 | (pts >> 29 & 0x0E)), (byte) (pts >> 22), (byte) (pts >> 14 & 0xFE | 1),
          (byte) (pts >> 7), (byte) (pts << 1 & 0xFE | 1)}, 0, 5);
      if (streamType == 0x1B) pes.write(AVC_DELIMITER, 0, AVC_DELIMITER.length);
      if (streamType == 0x24) pes.write(HEVC_DELIMITER, 0, HEVC_DELIMITER.length);
      if (config != null) pes.write(config, 0, config.length);
      pes.write(data, 0, data.length);
      byte[] payload = pes.toByteArray();
      // A bounded PES ends where its length says, so a reader hands the frame on without waiting for the next one to start.
      if (payload.length - 6 <= 0xFFFF) {
        payload[4] = (byte) ((payload.length - 6) >> 8);
        payload[5] = (byte) (payload.length - 6);
      }
      int offset = 0;
      boolean first = true;
      while (offset < payload.length) {
        offset += videoPacket(out, payload, offset, first, first ? (pts - 3000 + WRAP) % WRAP : -1, first && key);
        first = false;
      }
      return out.toByteArray();
    }

    private int videoPacket(ByteArrayOutputStream out, byte[] payload, int offset, boolean start, long pcr, boolean randomAccess) {
      int remaining = payload.length - offset;
      int adaptation = pcr >= 0 || randomAccess ? 1 + (pcr >= 0 ? 6 : 0) : -1;
      int capacity = 184 - (adaptation >= 0 ? 1 + adaptation : 0);
      if (remaining < capacity) {
        if (adaptation < 0) {
          adaptation = 0;
          capacity = 183;
        }
        adaptation += capacity - Math.min(remaining, capacity);
      }
      int size = Math.min(remaining, capacity);
      out.write(0x47);
      out.write((start ? 0x40 : 0) | pid >> 8);
      out.write(pid & 0xFF);
      out.write((adaptation >= 0 ? 0x30 : 0x10) | (videoCounter++ & 0x0F));
      if (adaptation >= 0) {
        out.write(adaptation);
        int written = 0;
        if (adaptation > 0) {
          out.write((randomAccess ? 0x40 : 0) | (pcr >= 0 ? 0x10 : 0));
          written++;
          if (pcr >= 0) {
            out.write(new byte[] {(byte) (pcr >> 25), (byte) (pcr >> 17), (byte) (pcr >> 9), (byte) (pcr >> 1),
                (byte) ((pcr & 1) << 7 | 0x7E), 0}, 0, 6);
            written += 6;
          }
        }
        for (; written < adaptation; written++) out.write(0xFF);
      }
      out.write(payload, offset, size);
      return size;
    }

    private static byte[] section(byte[] body, int tableId) {
      int length = body.length + 4;
      byte[] section = new byte[3 + length];
      section[0] = (byte) tableId;
      section[1] = (byte) (0xB0 | length >> 8);
      section[2] = (byte) length;
      System.arraycopy(body, 0, section, 3, body.length);
      int crc = crc32(section, section.length - 4);
      for (int i = 0; i < 4; i++) section[section.length - 4 + i] = (byte) (crc >> (24 - 8 * i));
      return section;
    }

    private static void psiPacket(ByteArrayOutputStream out, int pid, int counter, byte[] section) {
      byte[] packet = new byte[188];
      Arrays.fill(packet, (byte) 0xFF);
      packet[0] = 0x47;
      packet[1] = (byte) (0x40 | pid >> 8);
      packet[2] = (byte) pid;
      packet[3] = (byte) (0x10 | (counter & 0x0F));
      packet[4] = 0;
      System.arraycopy(section, 0, packet, 5, section.length);
      out.write(packet, 0, 188);
    }

    /** CRC-32/MPEG-2: polynomial 0x04C11DB7, no reflection, no final xor. */
    private static int crc32(byte[] data, int length) {
      int crc = 0xFFFFFFFF;
      for (int i = 0; i < length; i++) {
        crc ^= (data[i] & 0xFF) << 24;
        for (int bit = 0; bit < 8; bit++) crc = crc < 0 ? (crc << 1) ^ 0x04C11DB7 : crc << 1;
      }
      return crc;
    }
  }
}

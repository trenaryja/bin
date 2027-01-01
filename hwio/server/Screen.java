import android.graphics.Rect;
import android.hardware.display.VirtualDisplay;
import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.os.Binder;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.os.Parcel;
import android.util.Size;
import android.view.Display;
import android.view.Surface;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Proxy;
import java.util.ArrayList;
import java.util.List;
import java.util.stream.Collectors;

/**
 * The phone's main display as H.264 or HEVC ({@link HwioServer#mime}) in MPEG-TS on {@code hwio_<scid>_screen}, mirrored as the shell user the way scrcpy 5.1's {@code ScreenCapture} does: DisplayManager's hidden static {@code createVirtualDisplay}, else SurfaceControl's {@code createDisplay} on the display's layer stack.
 * - Sized like a camera: the largest that fits the size bound at the display's shape and the encoder's alignment, at the display's top refresh rate or the fps bound, whichever is lower.
 * - Counts against the phone's hardware encoder like a camera ({@link HwioServer#MAX_LOAD}), beside the encoders its other groups hold ({@link HwioServer.Held}): the rate steps down until they fit together, and none fitting refuses naming them.
 * - Paced through a {@link HwioServer.GlRelay}: a still screen still sends every frame, so hwio never reads it as stalled.
 * - Says {@code screen display off} or {@code screen display on} on stdout as the display's power state changes (and once at start): off, doze and doze-suspend show no picture, and frames keep flowing black. It never wakes the phone.
 * - Exits {@link HwioServer#EXIT_TURNED} once the display turns or changes size, so hwio restarts it in its new shape.
 */
final class Screen {
  static final String NAME = "screen";
  /** {@code DisplayManager.EVENT_FLAG_DISPLAY_CHANGED}, hidden; the value scrcpy 5.1 passes. */
  private static final long EVENT_FLAG_DISPLAY_CHANGED = 1L << 2;
  /** The relay, held for the stream's life: once unreachable, its SurfaceTexture is collected and frames stop. */
  private static HwioServer.GlRelay relay;

  private Screen() {}

  /** Starts the mirror; refuses with exit 3 and its cause when the phone can't mirror its screen, and exits 1 (hwio retries) when the encoder says its failure is transient. */
  static void start(String scid, int maxLong, int maxShort, int maxFps, int bitrate, List<HwioServer.Held> held) throws Exception {
    try {
      mirrorScreen(scid, maxLong, maxShort, maxFps, bitrate, held);
    } catch (MediaCodec.CodecException e) {
      if (e.isTransient() || e.isRecoverable()) HwioServer.fail(1, "screen encoder failed (" + e + "); retrying");
      // Unmeasured on phones: whether a failure the codec calls neither transient nor recoverable is this encoder's limit or another app holding it.
      HwioServer.fail(HwioServer.EXIT_UNSUPPORTED, "the encoder refused this phone's screen (" + e + "); is another app holding its hardware encoders? Close recorders and calls, or ask for a lower --size or --fps");
    } catch (ReflectiveOperationException | RuntimeException e) {
      // The hidden display APIs are the phone's to change: any failure reading them is this Android not offering the screen, never a loss to retry.
      HwioServer.fail(HwioServer.EXIT_UNSUPPORTED, "can't stream this phone's screen: " + cause(e));
    }
  }

  private static void mirrorScreen(String scid, int maxLong, int maxShort, int maxFps, int bitrate, List<HwioServer.Held> held) throws Exception {
    Shape shape = Shape.read();
    if (shape.refresh < 1) HwioServer.fail(HwioServer.EXIT_UNSUPPORTED, "this phone's display lists no modes, so no frame rate to stream it at");
    MediaCodecInfo.VideoCapabilities encoder = HwioServer.encoderCapabilities(HwioServer.mime).getVideoCapabilities();
    Size size = fit(shape, maxLong, maxShort, encoder);
    List<Integer> rates = rates(Math.min(maxFps, shape.refresh));
    // The vendor's table gates a rate only under the opt-in budget: it undersells encoders (HwioServer.MAX_LOAD).
    if (!Double.isInfinite(HwioServer.MAX_LOAD))
      while (!rates.isEmpty() && !encoder.areSizeAndRateSupported(size.getWidth(), size.getHeight(), rates.get(0))) rates.remove(0);
    if (rates.isEmpty()) HwioServer.fail(HwioServer.EXIT_UNSUPPORTED, "this phone's encoder can't take its screen at " + size + " at any rate");
    int fps = fitRate(size, rates, held, encoder);
    String list = rates.stream().map(String::valueOf).collect(Collectors.joining(","));
    HwioServer.Encoder out = new HwioServer.Encoder(NAME, "hwio_" + scid + "_" + NAME, size, fps, bitrate, list, size.getWidth() + "x" + size.getHeight(), HwioServer.DynamicRange.STANDARD, true);
    relay = new HwioServer.GlRelay(out.surface, size, 0, false, NAME, fps, HwioServer.DynamicRange.STANDARD);
    mirror(relay.input(), size, shape);
    watch(shape);
  }

  /** The main display as DisplayManagerGlobal reports it, by the fields scrcpy 5.1 reads: its size as shown (already turned), rotation and layer stack, and its fastest mode's refresh rate. */
  private static final class Shape {
    final int width;
    final int height;
    final int rotation;
    final int layerStack;
    final int refresh;
    /** Whether the panel shows nothing: {@code Display.STATE_OFF}, {@code STATE_DOZE} or {@code STATE_DOZE_SUSPEND}. */
    final boolean dark;

    private Shape(Object info) throws ReflectiveOperationException {
      Class<?> type = info.getClass();
      width = type.getDeclaredField("logicalWidth").getInt(info);
      height = type.getDeclaredField("logicalHeight").getInt(info);
      rotation = type.getDeclaredField("rotation").getInt(info);
      layerStack = type.getDeclaredField("layerStack").getInt(info);
      int power = type.getDeclaredField("state").getInt(info);
      dark = power == Display.STATE_OFF || power == Display.STATE_DOZE || power == Display.STATE_DOZE_SUSPEND;
      // The current mode can be a slower one Android drops to while nothing moves (Pixels idle at 60 Hz): the stream keeps the fastest.
      float top = 0;
      for (Display.Mode mode : (Display.Mode[]) type.getDeclaredField("supportedModes").get(info)) top = Math.max(top, mode.getRefreshRate());
      refresh = Math.round(top);
    }

    static Shape read() throws ReflectiveOperationException {
      Object manager = displayManager();
      Object info = manager.getClass().getMethod("getDisplayInfo", int.class).invoke(manager, Display.DEFAULT_DISPLAY);
      if (info == null) HwioServer.fail(1, "the display service lists no main display; retrying");
      return new Shape(info);
    }

    boolean same(Shape other) {
      return width == other.width && height == other.height && rotation == other.rotation;
    }
  }

  private static Object displayManager() throws ReflectiveOperationException {
    return Class.forName("android.hardware.display.DisplayManagerGlobal").getDeclaredMethod("getInstance").invoke(null);
  }

  /** The largest size within the bound at the display's shape, each side a whole multiple of the encoder's alignment, that the encoder takes. */
  private static Size fit(Shape shape, int maxLong, int maxShort, MediaCodecInfo.VideoCapabilities encoder) {
    int longSide = Math.max(shape.width, shape.height), shortSide = Math.min(shape.width, shape.height);
    double scale = Math.min(1, Math.min((double) maxLong / longSide, (double) maxShort / shortSide));
    int align = Math.max(encoder.getWidthAlignment(), encoder.getHeightAlignment());
    for (int blocks = (int) (longSide * scale) / align; blocks > 0; blocks--) {
      int major = blocks * align, minor = Math.max(align, shortSide * major / longSide / align * align);
      Size size = shape.width >= shape.height ? new Size(major, minor) : new Size(minor, major);
      if (encoder.isSizeSupported(size.getWidth(), size.getHeight())) return size;
    }
    HwioServer.fail(HwioServer.EXIT_UNSUPPORTED, "this phone's encoder takes no size of its " + shape.width + "x" + shape.height + " screen");
    return null;
  }

  /** The highest of {@code rates} at which the screen and the {@code held} encoders together stay within {@link HwioServer#MAX_LOAD}; none refuses, naming what holds the encoder. */
  private static int fitRate(Size size, List<Integer> rates, List<HwioServer.Held> held, MediaCodecInfo.VideoCapabilities encoder) {
    double taken = HwioServer.Held.load(held, encoder);
    double load = taken;
    for (int rate : rates) {
      load = taken + HwioServer.load(encoder, size.getWidth(), size.getHeight(), rate);
      if (load <= HwioServer.MAX_LOAD) return rate;
    }
    HwioServer.fail(HwioServer.EXIT_UNSUPPORTED, "this phone's encoder can't keep up with its screen at " + size + " at any rate"
        + HwioServer.Held.refusal(held, load, "give this phone a lower --size or --fps"));
    return 0;
  }

  /** {@code top} and each rate that divides it evenly, highest first: where a slower restart can land, every frame paced alike. */
  private static List<Integer> rates(int top) {
    List<Integer> rates = new ArrayList<>();
    for (int divisor = 1; divisor <= top; divisor++) if (top % divisor == 0) rates.add(top / divisor);
    return rates;
  }

  /** Mirrors the main display onto {@code surface} at {@code size}; the display it makes is freed on exit ({@link HwioServer#ON_EXIT}). */
  private static void mirror(Surface surface, Size size, Shape shape) {
    Throwable viaDisplayManager;
    try {
      VirtualDisplay display = (VirtualDisplay) android.hardware.display.DisplayManager.class
          .getMethod("createVirtualDisplay", String.class, int.class, int.class, int.class, Surface.class)
          .invoke(null, "hwio", size.getWidth(), size.getHeight(), Display.DEFAULT_DISPLAY, surface);
      if (display != null) {
        HwioServer.ON_EXIT.add(display::release);
        return;
      }
      viaDisplayManager = new IllegalStateException("made no display");
    } catch (ReflectiveOperationException | RuntimeException e) {
      viaDisplayManager = cause(e);
    }
    try {
      Class<?> control = Class.forName("android.view.SurfaceControl");
      // Since Android 12 a shell process can't make a secure display; Android 12's previews still said 30, with codename S.
      boolean secure = Build.VERSION.SDK_INT < 30 || Build.VERSION.SDK_INT == 30 && !"S".equals(Build.VERSION.CODENAME);
      IBinder token = (IBinder) control.getMethod("createDisplay", String.class, boolean.class).invoke(null, "hwio", secure);
      HwioServer.ON_EXIT.add(() -> {
        try {
          control.getMethod("destroyDisplay", IBinder.class).invoke(null, token);
        } catch (ReflectiveOperationException ignored) {
          // Exiting anyway: nothing more to try.
        }
      });
      control.getMethod("openTransaction").invoke(null);
      try {
        control.getMethod("setDisplaySurface", IBinder.class, Surface.class).invoke(null, token, surface);
        control.getMethod("setDisplayProjection", IBinder.class, int.class, Rect.class, Rect.class)
            .invoke(null, token, 0, new Rect(0, 0, shape.width, shape.height), new Rect(0, 0, size.getWidth(), size.getHeight()));
        control.getMethod("setDisplayLayerStack", IBinder.class, int.class).invoke(null, token, shape.layerStack);
      } finally {
        control.getMethod("closeTransaction").invoke(null);
      }
    } catch (ReflectiveOperationException | RuntimeException e) {
      HwioServer.fail(HwioServer.EXIT_UNSUPPORTED, "can't mirror this phone's screen as the shell user: DisplayManager " + viaDisplayManager + "; SurfaceControl " + cause(e));
    }
  }

  private static Throwable cause(Exception e) {
    return e instanceof InvocationTargetException && e.getCause() != null ? e.getCause() : e;
  }

  /** Exits {@link HwioServer#EXIT_TURNED} once the main display's shape moves from {@code start}, heard through the window manager's listener and DisplayManagerGlobal's, the latter by whichever of scrcpy 5.1's three signatures this Android has, newest first. */
  private static void watch(Shape start) throws ReflectiveOperationException {
    HandlerThread thread = new HandlerThread("screen-watch");
    thread.start();
    Handler handler = new Handler(thread.getLooper());
    Boolean[] told = {null};
    Runnable check = () -> {
      try {
        Shape now = Shape.read();
        if (told[0] == null || told[0] != now.dark) {
          told[0] = now.dark;
          HwioServer.say(NAME + " display " + (now.dark ? "off" : "on"));
        }
        if (!now.same(start)) HwioServer.fail(HwioServer.EXIT_TURNED, "screen turned to " + now.width + "x" + now.height + " (rotation " + now.rotation * 90 + ")");
      } catch (ReflectiveOperationException e) {
        HwioServer.fail(1, "screen: can't read the display (" + e + ")");
      }
    };
    Class<?> type = Class.forName("android.hardware.display.DisplayManager$DisplayListener");
    Object listener = Proxy.newProxyInstance(Screen.class.getClassLoader(), new Class<?>[] {type}, (proxy, method, args) -> {
      switch (method.getName()) {
        case "onDisplayChanged":
          if ((int) args[0] == Display.DEFAULT_DISPLAY) check.run();
          return null;
        case "hashCode":
          return System.identityHashCode(proxy);
        case "equals":
          return proxy == args[0];
        case "toString":
          return "hwio screen listener";
        default:
          return null;
      }
    });
    Object manager = displayManager();
    try {
      manager.getClass().getMethod("registerDisplayListener", type, Handler.class, long.class, String.class)
          .invoke(manager, listener, handler, EVENT_FLAG_DISPLAY_CHANGED, "com.android.shell");
    } catch (NoSuchMethodException newest) {
      try {
        manager.getClass().getMethod("registerDisplayListener", type, Handler.class, long.class)
            .invoke(manager, listener, handler, EVENT_FLAG_DISPLAY_CHANGED);
      } catch (NoSuchMethodException older) {
        manager.getClass().getMethod("registerDisplayListener", type, Handler.class).invoke(manager, listener, handler);
      }
    }
    // Some builds of Android 14 and 15 never send the events above (https://github.com/Genymobile/scrcpy/issues/5908).
    Binder windowListener = new Binder() {
      @Override
      protected boolean onTransact(int code, Parcel data, Parcel reply, int flags) {
        return handler.post(check);
      }
    };
    Class<?> windowType = Class.forName("android.view.IDisplayWindowListener");
    // Asked of the service itself: from Android 17, WindowManagerGlobal hands it only to processes Android started as apps.
    Object windows = Class.forName("android.view.IWindowManager$Stub").getMethod("asInterface", IBinder.class)
        .invoke(null, Class.forName("android.os.ServiceManager").getMethod("getService", String.class).invoke(null, "window"));
    windows.getClass().getMethod("registerDisplayWindowListener", windowType)
        .invoke(windows, Proxy.newProxyInstance(Screen.class.getClassLoader(), new Class<?>[] {windowType}, (proxy, method, args) -> windowListener));
    // A turn between reading the shape and listening would otherwise go unheard.
    handler.post(check);
  }
}

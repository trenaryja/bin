import android.graphics.Rect;
import android.hardware.camera2.CameraCharacteristics;
import android.hardware.camera2.CameraMetadata;
import android.hardware.camera2.CaptureRequest;
import android.hardware.camera2.CaptureResult;
import android.hardware.camera2.params.Capability;
import android.hardware.camera2.params.MeteringRectangle;
import android.os.Build;
import android.os.SystemClock;
import android.util.Range;
import android.util.Size;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** One camera's picture settings past its stream, as {@code set} control lines ask for them: zoom, exposure, focus, white balance, a metering point, face priority, flicker, torch, stabilization, background blur, low-light boost and tuning. Every request carries all of them ({@link #apply}); numeric ones ease once per frame ({@link #step}). Values arrive canonical (hwio's controls.ts parses what people type); what this camera can't do is refused, and what it can only partly do is clamped, each with a line on stderr naming why. */
final class Controls {
  /** A number moving between two values along eased progress samples, in log space where ratios matter (zoom, ISO, shutter). */
  private static final class Ease {
    double now, from, to;
    private long start, ms;
    private float[] samples;
    private final boolean log;

    Ease(double now, boolean log) {
      this.now = from = to = now;
      this.log = log;
    }

    void toward(double target, long ms, float[] samples) {
      from = now;
      to = target;
      start = SystemClock.uptimeMillis();
      this.ms = Math.max(ms, 0);
      this.samples = samples;
    }

    /** Advances to this frame's value; false when it isn't moving. */
    boolean step() {
      if (samples == null) return false;
      double t = ms == 0 ? 1 : Math.min(1, (SystemClock.uptimeMillis() - start) / (double) ms);
      double at = t * (samples.length - 1);
      int i = Math.min((int) at, samples.length - 2);
      double eased = samples[i] + (samples[i + 1] - samples[i]) * (at - i);
      now = log ? Math.exp(Math.log(from) + eased * (Math.log(to) - Math.log(from))) : from + eased * (to - from);
      if (t >= 1) {
        now = to;
        samples = null;
      }
      return true;
    }
  }

  /** White-balance presets by name, and the color temperature each stands for (CIE illuminants and lamp ratings). */
  private static final String[] PRESETS = {"tungsten", "warm-fluorescent", "fluorescent", "daylight", "cloudy", "shade"};
  private static final int[] PRESET_MODES = {
    CaptureRequest.CONTROL_AWB_MODE_INCANDESCENT, CaptureRequest.CONTROL_AWB_MODE_WARM_FLUORESCENT,
    CaptureRequest.CONTROL_AWB_MODE_FLUORESCENT, CaptureRequest.CONTROL_AWB_MODE_DAYLIGHT,
    CaptureRequest.CONTROL_AWB_MODE_CLOUDY_DAYLIGHT, CaptureRequest.CONTROL_AWB_MODE_SHADE,
  };
  private static final int[] PRESET_KELVIN = {2856, 3000, 4150, 5500, 6500, 7500};

  /** How much of the picture's short side a metering point covers unless the line says: about a face at a desk at 1× (in this session's demo frames a face spans a fifth to a third of the picture's height). */
  private static final double POINT_SIZE = 0.2;

  /** A setting that is one request key, set by its modes' names in the order Camera2 numbers them. */
  private static final class Mode {
    final String setting;
    final String[] names;
    final CaptureRequest.Key<Integer> key;
    final CameraCharacteristics.Key<int[]> offered;

    Mode(String setting, String[] names, CaptureRequest.Key<Integer> key, CameraCharacteristics.Key<int[]> offered) {
      this.setting = setting;
      this.names = names;
      this.key = key;
      this.offered = offered;
    }
  }

  private static final String[] QUALITY = {"off", "fast", "hq"};
  private static final Mode[] MODES = {
    new Mode("ois", new String[] {"off", "on"}, CaptureRequest.LENS_OPTICAL_STABILIZATION_MODE, CameraCharacteristics.LENS_INFO_AVAILABLE_OPTICAL_STABILIZATION),
    new Mode("noise", QUALITY, CaptureRequest.NOISE_REDUCTION_MODE, CameraCharacteristics.NOISE_REDUCTION_AVAILABLE_NOISE_REDUCTION_MODES),
    new Mode("edge", QUALITY, CaptureRequest.EDGE_MODE, CameraCharacteristics.EDGE_AVAILABLE_EDGE_MODES),
    new Mode("hotpixel", QUALITY, CaptureRequest.HOT_PIXEL_MODE, CameraCharacteristics.HOT_PIXEL_AVAILABLE_HOT_PIXEL_MODES),
    new Mode("shading", QUALITY, CaptureRequest.SHADING_MODE, CameraCharacteristics.SHADING_AVAILABLE_MODES),
    new Mode("aberration", QUALITY, CaptureRequest.COLOR_CORRECTION_ABERRATION_MODE, CameraCharacteristics.COLOR_CORRECTION_AVAILABLE_ABERRATION_MODES),
    new Mode("distortion", QUALITY, CaptureRequest.DISTORTION_CORRECTION_MODE, CameraCharacteristics.DISTORTION_CORRECTION_AVAILABLE_MODES),
    new Mode("tonemap", new String[] {"curve", "fast", "hq"}, CaptureRequest.TONEMAP_MODE, CameraCharacteristics.TONEMAP_AVAILABLE_TONE_MAP_MODES),
    new Mode("facedetect", new String[] {"off", "simple", "full"}, CaptureRequest.STATISTICS_FACE_DETECT_MODE, CameraCharacteristics.STATISTICS_INFO_AVAILABLE_FACE_DETECT_MODES),
  };

  private final String id;
  private final CameraCharacteristics c;
  private final int fps;
  /** Who asked for the setting being set. */
  private String streams;

  private final Ease zoom;
  private Ease ev, iso, shutter, focus, mired, pointX, pointY;
  private double pointSize = POINT_SIZE;
  /** The stream a metering point was given in: its picture's turn and aspect map the point onto the sensor. */
  private int pointTurns;
  private Size pointFrame;
  private boolean aeLock, awbLock, torch, face, blur, lowLight;
  private int stabilization = CaptureRequest.CONTROL_VIDEO_STABILIZATION_MODE_OFF;
  /** The torch's brightness level, 1 to the camera's maximum; null leaves it at the camera's default. */
  private Integer torchLevel;
  private int awbMode = CaptureRequest.CONTROL_AWB_MODE_AUTO;
  private Integer flicker;
  /** What the camera was opened with: what {@code default} gives back. */
  private final CaptureRequest original;
  private final double originalZoom;
  /** Each request key set by its mode or its own name; null once given back. */
  private final Map<CaptureRequest.Key<?>, Object> keys = new LinkedHashMap<>();
  /** The camera's own latest exposure and focus, where a manual setting or a lock starts from. */
  private Integer seenIso;
  private Long seenExposure;
  private Float seenFocus;
  /** A manual exposure waits for the camera's own exposure to fill the half not given; set once it can apply. */
  private boolean manualWaiting;

  Controls(String id, CameraCharacteristics characteristics, int fps, Float rawZoom, CaptureRequest original) {
    this.id = id;
    this.c = characteristics;
    this.fps = fps;
    this.original = original;
    originalZoom = rawZoom != null ? rawZoom : 1;
    zoom = c.get(CameraCharacteristics.CONTROL_ZOOM_RATIO_RANGE) == null ? null : new Ease(originalZoom, true);
  }

  double zoomNow() {
    return zoom == null ? 1 : zoom.now;
  }

  /** Sets {@code key} to {@code value}, reached over {@code ms} along {@code ease} where it's a number; one refused throws and changes nothing. {@code streams}: who asked ({@code HwioServer.Device.streamsFrom}), for a clamp's line to name. */
  void set(String streams, String key, String value, long ms, float[] ease, int turns, Size frame) {
    this.streams = streams;
    switch (key) {
      case "zoom": {
        if (zoom == null) throw refused("has no zoom");
        Range<Float> range = c.get(CameraCharacteristics.CONTROL_ZOOM_RATIO_RANGE);
        zoom.toward(value.equals("default") ? originalZoom : clamp("zoom", value, range.getLower(), range.getUpper(), "x"), ms, ease);
        break;
      }
      case "ev": {
        Range<Integer> range = c.get(CameraCharacteristics.CONTROL_AE_COMPENSATION_RANGE);
        double step = c.get(CameraCharacteristics.CONTROL_AE_COMPENSATION_STEP).doubleValue();
        if (range == null || range.getUpper() == 0) throw refused("has no exposure compensation");
        double stops = clamp("ev", value, range.getLower() * step, range.getUpper() * step, " stops");
        if (ev == null) ev = new Ease(0, false);
        ev.toward(stops, ms, ease);
        break;
      }
      case "exposure": {
        if (value.equals("lock") && !Boolean.TRUE.equals(c.get(CameraCharacteristics.CONTROL_AE_LOCK_AVAILABLE)))
          throw refused("can't lock exposure");
        aeLock = value.equals("lock");
        break;
      }
      case "iso": {
        manualSensor();
        if (value.equals("auto")) iso = null;
        else {
          Range<Integer> range = c.get(CameraCharacteristics.SENSOR_INFO_SENSITIVITY_RANGE);
          double target = clamp("iso", value, range.getLower(), range.getUpper(), "");
          iso = moving(iso, seenIso == null ? target : seenIso, true, target, ms, ease);
        }
        break;
      }
      case "shutter": {
        manualSensor();
        if (value.equals("auto")) shutter = null;
        else {
          Range<Long> range = c.get(CameraCharacteristics.SENSOR_INFO_EXPOSURE_TIME_RANGE);
          // Longer than a frame would drop the rate.
          double frameNs = 1e9 / fps, longest = Math.min(range.getUpper(), frameNs);
          double target = 1e9 * clamp("shutter", value, range.getLower() / 1e9, longest / 1e9, longest == frameNs ? " s at " + fps + " fps" : " s");
          shutter = moving(shutter, seenExposure == null ? target : seenExposure, true, target, ms, ease);
        }
        break;
      }
      case "focus": {
        Float nearest = c.get(CameraCharacteristics.LENS_INFO_MINIMUM_FOCUS_DISTANCE);
        if (value.equals("auto")) focus = null;
        else if (nearest == null || nearest == 0) throw refused("has fixed focus");
        else if (value.equals("lock")) focus = new Ease(seenFocus == null ? 0 : seenFocus, false);
        else {
          Integer calibration = c.get(CameraCharacteristics.LENS_INFO_FOCUS_DISTANCE_CALIBRATION);
          if (calibration != null && calibration == CameraMetadata.LENS_INFO_FOCUS_DISTANCE_CALIBRATION_UNCALIBRATED)
            System.err.printf("camera %s's focus distances are uncalibrated: a distance lands near it, not on it%n", id);
          double target = clamp("focus", value, 0, nearest, " diopters");
          focus = moving(focus, seenFocus == null ? target : seenFocus, false, target, ms, ease);
        }
        break;
      }
      case "wb":
        whiteBalance(value, ms, ease);
        break;
      case "point": {
        Integer af = c.get(CameraCharacteristics.CONTROL_MAX_REGIONS_AF), ae = c.get(CameraCharacteristics.CONTROL_MAX_REGIONS_AE);
        if ((af == null || af == 0) && (ae == null || ae == 0)) throw refused("can't meter or focus on a point");
        if (value.equals("auto")) {
          pointX = pointY = null;
          return;
        }
        String[] parts = value.split(",");
        double x = Double.parseDouble(parts[0]), y = Double.parseDouble(parts[1]);
        pointSize = parts.length > 2 ? Double.parseDouble(parts[2]) : POINT_SIZE;
        pointTurns = turns;
        pointFrame = frame;
        pointX = moving(pointX, x, false, x, ms, ease);
        pointY = moving(pointY, y, false, y, ms, ease);
        break;
      }
      case "face": {
        if (value.equals("on") && blur) throw refused("runs face priority or background blur, not both: set blur=off first");
        if (value.equals("on") && !has(c.get(CameraCharacteristics.CONTROL_AVAILABLE_SCENE_MODES), CaptureRequest.CONTROL_SCENE_MODE_FACE_PRIORITY))
          throw refused("has no face priority");
        face = value.equals("on");
        break;
      }
      case "flicker": {
        int mode = value.equals("off") ? CaptureRequest.CONTROL_AE_ANTIBANDING_MODE_OFF
            : value.equals("50") ? CaptureRequest.CONTROL_AE_ANTIBANDING_MODE_50HZ
            : value.equals("60") ? CaptureRequest.CONTROL_AE_ANTIBANDING_MODE_60HZ
            : CaptureRequest.CONTROL_AE_ANTIBANDING_MODE_AUTO;
        flicker = offered(CameraCharacteristics.CONTROL_AE_AVAILABLE_ANTIBANDING_MODES, mode, value.equals("off") || value.equals("auto") ? value + " anti-banding" : value + " Hz anti-banding");
        break;
      }
      case "torch": {
        if (!value.equals("off") && !Boolean.TRUE.equals(c.get(CameraCharacteristics.FLASH_INFO_AVAILABLE))) throw refused("has no torch");
        // First, since it may refuse.
        Integer level = value.equals("on") || value.equals("off") ? null : Integer.valueOf(torchLevel(Double.parseDouble(value)));
        torch = !value.equals("off");
        torchLevel = level;
        break;
      }
      case "stabilize": {
        stabilization = value.equals("preview")
            ? offered(CameraCharacteristics.CONTROL_AVAILABLE_VIDEO_STABILIZATION_MODES, CaptureRequest.CONTROL_VIDEO_STABILIZATION_MODE_PREVIEW_STABILIZATION, "preview stabilization")
            : value.equals("on")
                ? offered(CameraCharacteristics.CONTROL_AVAILABLE_VIDEO_STABILIZATION_MODES, CaptureRequest.CONTROL_VIDEO_STABILIZATION_MODE_ON, "video stabilization")
                : CaptureRequest.CONTROL_VIDEO_STABILIZATION_MODE_OFF;
        break;
      }
      case "blur": {
        if (value.equals("on")) bokeh(frame);
        blur = value.equals("on");
        break;
      }
      case "lowlight": {
        if (value.equals("on")) {
          if (Build.VERSION.SDK_INT < 35) throw refused("boosts low light only on Android 15+");
          offered(CameraCharacteristics.CONTROL_AE_AVAILABLE_MODES, CaptureRequest.CONTROL_AE_MODE_ON_LOW_LIGHT_BOOST_BRIGHTNESS_PRIORITY, "low-light boost");
        }
        lowLight = value.equals("on");
        break;
      }
      default:
        for (Mode mode : MODES)
          if (mode.setting.equals(key)) {
            int number = Arrays.asList(mode.names).indexOf(value);
            if (number < 0 && !value.equals("default")) throw new IllegalArgumentException(key + " takes " + String.join(", ", mode.names));
            keys.put(mode.key, number < 0 ? null : offered(mode.offered, number, key + "=" + value));
            return;
          }
        if (!key.contains(".")) throw new IllegalArgumentException("no setting " + key);
        setRaw(key, value);
    }
  }

  /** What a camera offers of the settings that vary most by phone, as {@code set} spells them: its stabilize modes, its torch's brightness levels (0 without a torch, 1 when it can't dim), the largest size it blurs the background at (null without), and whether it boosts low light. */
  static JSONObject offers(CameraCharacteristics c) throws JSONException {
    JSONArray stabilize = new JSONArray().put("off");
    if (has(c.get(CameraCharacteristics.CONTROL_AVAILABLE_VIDEO_STABILIZATION_MODES), CaptureRequest.CONTROL_VIDEO_STABILIZATION_MODE_ON)) stabilize.put("on");
    if (has(c.get(CameraCharacteristics.CONTROL_AVAILABLE_VIDEO_STABILIZATION_MODES), CaptureRequest.CONTROL_VIDEO_STABILIZATION_MODE_PREVIEW_STABILIZATION)) stabilize.put("preview");
    Integer levels = !Boolean.TRUE.equals(c.get(CameraCharacteristics.FLASH_INFO_AVAILABLE)) ? Integer.valueOf(0)
        : Build.VERSION.SDK_INT >= 35 ? c.get(CameraCharacteristics.FLASH_TORCH_STRENGTH_MAX_LEVEL) : null;
    Object blur = JSONObject.NULL;
    Capability[] capabilities = c.get(CameraCharacteristics.CONTROL_AVAILABLE_EXTENDED_SCENE_MODE_CAPABILITIES);
    if (capabilities != null)
      for (Capability capability : capabilities)
        if (capability.getMode() == CaptureRequest.CONTROL_EXTENDED_SCENE_MODE_BOKEH_CONTINUOUS) blur = capability.getMaxStreamingSize().toString();
    return new JSONObject()
        .put("stabilize", stabilize)
        .put("torchLevels", levels == null ? 1 : levels)
        .put("blur", blur)
        .put("lowlight", Build.VERSION.SDK_INT >= 35 && has(c.get(CameraCharacteristics.CONTROL_AE_AVAILABLE_MODES), CaptureRequest.CONTROL_AE_MODE_ON_LOW_LIGHT_BOOST_BRIGHTNESS_PRIORITY));
  }

  /** A share of the torch's brightness, 0-1, as one of its levels: at least 1, since 0 isn't a level. */
  private int torchLevel(double share) {
    Integer max = Build.VERSION.SDK_INT >= 35 ? c.get(CameraCharacteristics.FLASH_TORCH_STRENGTH_MAX_LEVEL) : null;
    if (max == null || max <= 1)
      throw refused(Build.VERSION.SDK_INT < 35 ? "sets torch brightness only on Android 15+" : "has one torch brightness");
    return (int) Math.max(1, Math.round(share * max));
  }

  /** Refuses continuous bokeh unless this camera offers it at {@code frame}'s size, and says where its zoom holds it. */
  private void bokeh(Size frame) {
    Capability[] capabilities = c.get(CameraCharacteristics.CONTROL_AVAILABLE_EXTENDED_SCENE_MODE_CAPABILITIES);
    Capability found = null;
    if (capabilities != null)
      for (Capability capability : capabilities) if (capability.getMode() == CaptureRequest.CONTROL_EXTENDED_SCENE_MODE_BOKEH_CONTINUOUS) found = capability;
    if (found == null) throw refused("has no background blur (continuous bokeh)");
    if (face) throw refused("runs face priority or background blur, not both: set face=off first");
    Size most = found.getMaxStreamingSize();
    // 0x0 means any size the camera streams.
    if (frame != null && most.getWidth() > 0 && (long) frame.getWidth() * frame.getHeight() > (long) most.getWidth() * most.getHeight())
      throw refused("blurs the background at " + most.getWidth() + "x" + most.getHeight() + " at most; this stream is " + frame.getWidth() + "x" + frame.getHeight() + " (--size " + most.getWidth() + "x" + most.getHeight() + " fits)");
    Range<Float> zooms = found.getZoomRatioRange();
    if (zoom != null && !zooms.contains((float) zoom.now))
      System.err.printf("camera %s blurs the background at zoom %.2g-%.2gx; at %.2gx it may not%n", id, zooms.getLower(), zooms.getUpper(), zoom.now);
  }

  /** {@code ease}, or a new one starting at {@code start}, moving to {@code target}. */
  private static Ease moving(Ease ease, double start, boolean log, double target, long ms, float[] samples) {
    Ease moving = ease != null ? ease : new Ease(start, log);
    moving.toward(target, ms, samples);
    return moving;
  }

  private void whiteBalance(String value, long ms, float[] ease) {
    if (value.equals("auto") || value.equals("lock")) {
      if (value.equals("lock") && !Boolean.TRUE.equals(c.get(CameraCharacteristics.CONTROL_AWB_LOCK_AVAILABLE)))
        throw refused("can't lock white balance");
      awbLock = value.equals("lock");
      awbMode = CaptureRequest.CONTROL_AWB_MODE_AUTO;
      mired = null;
      return;
    }
    int preset = Arrays.asList(PRESETS).indexOf(value);
    if (preset >= 0) {
      awbMode = offered(CameraCharacteristics.CONTROL_AWB_AVAILABLE_MODES, PRESET_MODES[preset], value + " white balance");
      awbLock = false;
      mired = null;
      return;
    }
    Range<Integer> range = Cct.range(c);
    if (range != null) {
      double target = 1e6 / clamp("wb", value, range.getLower(), range.getUpper(), "K");
      // From auto, there's no temperature to ease from: it starts where it's going.
      mired = moving(mired, target, false, target, ms, ease);
      awbLock = false;
      return;
    }
    // Without a color-temperature control, the preset nearest in mireds, the scale eyes see warmth on evenly.
    double kelvin = Double.parseDouble(value);
    int nearest = -1;
    for (int i = 0; i < PRESETS.length; i++) {
      if (!has(c.get(CameraCharacteristics.CONTROL_AWB_AVAILABLE_MODES), PRESET_MODES[i])) continue;
      if (nearest < 0 || Math.abs(1e6 / PRESET_KELVIN[i] - 1e6 / kelvin) < Math.abs(1e6 / PRESET_KELVIN[nearest] - 1e6 / kelvin)) nearest = i;
    }
    if (nearest < 0) throw refused("has no white-balance presets");
    System.err.printf("camera %s has no kelvin white balance (needs Android 16 and its camera's support); %sK takes the nearest preset, %s (%dK)%n",
        id, value, PRESETS[nearest], PRESET_KELVIN[nearest]);
    awbMode = PRESET_MODES[nearest];
    awbLock = false;
    mired = null;
  }

  /** Any request key this camera takes, vendor keys included, by name; {@code default} gives it back to the camera. */
  private void setRaw(String name, String value) {
    List<String> names = new ArrayList<>();
    CaptureRequest.Key<?> found = null;
    for (CaptureRequest.Key<?> key : c.getAvailableCaptureRequestKeys()) {
      names.add(key.getName());
      if (key.getName().equals(name)) found = key;
    }
    if (found == null) throw refused("takes no request key " + name + "; it takes " + String.join(", ", names));
    keys.put(found, value.equals("default") ? null : typed(found, value));
  }

  private <T extends Number> T finite(CaptureRequest.Key<?> key, T number) {
    if (Double.isNaN(number.doubleValue()) || Double.isInfinite(number.doubleValue())) throw refused(key.getName() + " takes a finite number, not " + number);
    return number;
  }

  /** {@code value} as {@code key}'s type, read through Camera2's own (hidden) key type: a number, true/false, a comma list, a Range (lo,hi), Rect (l,t,r,b), Size (WxH) or metering regions (x,y,w,h,weight groups). */
  private Object typed(CaptureRequest.Key<?> key, String value) {
    Class<?> type;
    try {
      Object nativeKey = key.getClass().getMethod("getNativeKey").invoke(key);
      type = (Class<?>) nativeKey.getClass().getMethod("getType").invoke(nativeKey);
    } catch (ReflectiveOperationException e) {
      throw refused("can't read the type of " + key.getName() + ": " + e);
    }
    if (type.isPrimitive()) type = java.lang.reflect.Array.get(java.lang.reflect.Array.newInstance(type, 1), 0).getClass();
    String[] parts = value.split(",");
    try {
      if (type == Integer.class) return Integer.decode(value);
      if (type == Long.class) return Long.decode(value);
      if (type == Byte.class) return Byte.decode(value);
      if (type == Float.class) return finite(key, Float.parseFloat(value));
      if (type == Double.class) return finite(key, Double.parseDouble(value));
      if (type == Boolean.class) return value.equals("true") || value.equals("1");
      if (type == Range.class) {
        if (parts.length != 2) throw refused(key.getName() + " takes a Range: lo,hi (two whole numbers), not " + value);
        return new Range<>(Integer.decode(parts[0]), Integer.decode(parts[1]));
      }
      if (type == Rect.class) {
        if (parts.length != 4) throw refused(key.getName() + " takes a Rect: left,top,right,bottom (four whole numbers), not " + value);
        return new Rect(Integer.decode(parts[0]), Integer.decode(parts[1]), Integer.decode(parts[2]), Integer.decode(parts[3]));
      }
      if (type == Size.class) {
        String[] dims = value.split("[x,]");
        if (dims.length != 2) throw refused(key.getName() + " takes a Size: WxH or w,h (two whole numbers), not " + value);
        return new Size(Integer.decode(dims[0]), Integer.decode(dims[1]));
      }
      if (type == MeteringRectangle[].class) {
        if (parts.length % 5 != 0) throw refused(key.getName() + " takes MeteringRectangles: x,y,w,h,weight groups of five numbers, not " + value);
        MeteringRectangle[] regions = new MeteringRectangle[parts.length / 5];
        for (int i = 0; i < regions.length; i++) {
          int[] n = new int[5];
          for (int j = 0; j < 5; j++) n[j] = Integer.decode(parts[i * 5 + j]);
          regions[i] = new MeteringRectangle(n[0], n[1], n[2], n[3], n[4]);
        }
        return regions;
      }
      if (type == int[].class) return Arrays.stream(parts).mapToInt(Integer::decode).toArray();
      if (type == long[].class) return Arrays.stream(parts).mapToLong(Long::decode).toArray();
      if (type == float[].class) {
        float[] floats = new float[parts.length];
        for (int i = 0; i < parts.length; i++) floats[i] = finite(key, Float.parseFloat(parts[i]));
        return floats;
      }
      if (type == byte[].class) {
        byte[] bytes = new byte[parts.length];
        for (int i = 0; i < parts.length; i++) bytes[i] = Byte.decode(parts[i]);
        return bytes;
      }
    } catch (NumberFormatException e) {
      throw refused(key.getName() + " takes a " + type.getSimpleName() + ", not " + value);
    }
    throw refused(key.getName() + " takes a " + type.getSimpleName() + ", which hwio can't type yet");
  }

  private void manualSensor() {
    if (!has(c.get(CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES), CameraMetadata.REQUEST_AVAILABLE_CAPABILITIES_MANUAL_SENSOR))
      throw refused("has no manual exposure");
  }

  /** {@code mode} when the camera lists it under {@code key}; else refused as having no {@code missing}. */
  private int offered(CameraCharacteristics.Key<int[]> key, int mode, String missing) {
    if (!has(c.get(key), mode)) throw refused("has no " + missing);
    return mode;
  }

  private static boolean has(int[] modes, int mode) {
    return modes != null && Arrays.stream(modes).anyMatch(offered -> offered == mode);
  }

  private IllegalArgumentException refused(String why) {
    return new IllegalArgumentException("camera " + id + " " + why);
  }

  /** {@code value} within {@code low}-{@code high}; one moved there is named on stderr as it was asked, for {@code refusedSetting} in controls.ts to match. */
  private double clamp(String key, String value, double low, double high, String unit) {
    double asked = Double.parseDouble(value), kept = Math.max(low, Math.min(high, asked));
    // Relative, since a shutter is thousandths of a second; past the rounding of a `kept` sent back, which is no news.
    if (Math.abs(kept - asked) > 1e-3 * Math.abs(asked))
      System.err.printf(java.util.Locale.ROOT, "camera %s %s reaches %.4g-%.4g%s; %s clamped to %.4g for %s%n", id, key, low, high, unit, value, kept, streams);
    return kept;
  }

  /** Whether the frame {@code result} is of has the exposure its camera was after: set by hand, or found by the camera itself. */
  static boolean exposed(CaptureResult result) {
    Integer mode = result.get(CaptureResult.CONTROL_AE_MODE), state = result.get(CaptureResult.CONTROL_AE_STATE);
    return mode != null && mode == CaptureResult.CONTROL_AE_MODE_OFF || state == null
        || state != CaptureResult.CONTROL_AE_STATE_INACTIVE && state != CaptureResult.CONTROL_AE_STATE_SEARCHING;
  }

  /** Takes in a frame's result: the camera's own exposure and focus. True when a waiting manual exposure can now apply. */
  boolean observe(CaptureResult result) {
    seenIso = result.get(CaptureResult.SENSOR_SENSITIVITY);
    seenExposure = result.get(CaptureResult.SENSOR_EXPOSURE_TIME);
    seenFocus = result.get(CaptureResult.LENS_FOCUS_DISTANCE);
    boolean ready = manualWaiting && seenIso != null && seenExposure != null;
    if (ready) manualWaiting = false;
    return ready;
  }

  /** Moves every ease one frame on; true when any moved, so the request needs sending again. */
  boolean step() {
    boolean moved = false;
    for (Ease ease : new Ease[] {zoom, ev, iso, shutter, focus, mired, pointX, pointY}) if (ease != null) moved |= ease.step();
    return moved;
  }

  /** Puts every setting on {@code r}. */
  void apply(CaptureRequest.Builder r) {
    // First, since a key given back may be one of the settings below.
    for (CaptureRequest.Key<?> key : keys.keySet()) setAny(r, key, original.get(key));
    if (zoom != null) r.set(CaptureRequest.CONTROL_ZOOM_RATIO, (float) zoom.now);
    r.set(CaptureRequest.CONTROL_AE_LOCK, aeLock);
    if (ev != null) {
      double step = c.get(CameraCharacteristics.CONTROL_AE_COMPENSATION_STEP).doubleValue();
      r.set(CaptureRequest.CONTROL_AE_EXPOSURE_COMPENSATION, (int) Math.round(ev.now / step));
    }
    boolean manual = (iso != null || shutter != null) && (iso != null || seenIso != null) && (shutter != null || seenExposure != null);
    manualWaiting = (iso != null || shutter != null) && !manual;
    if (manual) {
      r.set(CaptureRequest.CONTROL_AE_MODE, CaptureRequest.CONTROL_AE_MODE_OFF);
      r.set(CaptureRequest.SENSOR_SENSITIVITY, (int) Math.round(iso != null ? iso.now : seenIso));
      r.set(CaptureRequest.SENSOR_EXPOSURE_TIME, Math.round(shutter != null ? shutter.now : seenExposure));
      r.set(CaptureRequest.SENSOR_FRAME_DURATION, 1_000_000_000L / fps);
    } else r.set(CaptureRequest.CONTROL_AE_MODE, lowLight ? CaptureRequest.CONTROL_AE_MODE_ON_LOW_LIGHT_BOOST_BRIGHTNESS_PRIORITY : CaptureRequest.CONTROL_AE_MODE_ON);
    r.set(CaptureRequest.FLASH_MODE, torch ? CaptureRequest.FLASH_MODE_TORCH : CaptureRequest.FLASH_MODE_OFF);
    if (torchLevel != null && Build.VERSION.SDK_INT >= 35) r.set(CaptureRequest.FLASH_STRENGTH_LEVEL, torchLevel);

    if (focus != null) {
      r.set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_OFF);
      r.set(CaptureRequest.LENS_FOCUS_DISTANCE, (float) focus.now);
    } else if (has(c.get(CameraCharacteristics.CONTROL_AF_AVAILABLE_MODES), CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_VIDEO)) {
      // The preview template autofocuses for stills (CONTINUOUS_PICTURE: fast, aggressive, hunts on every change in the scene); a feed wants the video mode's slow, smooth refocus (seen: the 5a's wide hunting on the wall).
      r.set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_VIDEO);
    }

    if (mired != null) {
      r.set(CaptureRequest.CONTROL_AWB_MODE, CaptureRequest.CONTROL_AWB_MODE_OFF);
      Cct.apply(r, (int) Math.round(1e6 / mired.now));
    } else {
      r.set(CaptureRequest.CONTROL_AWB_MODE, awbMode);
      r.set(CaptureRequest.CONTROL_AWB_LOCK, awbLock);
    }

    MeteringRectangle[] regions = {region()};
    Integer af = c.get(CameraCharacteristics.CONTROL_MAX_REGIONS_AF), ae = c.get(CameraCharacteristics.CONTROL_MAX_REGIONS_AE);
    if (af != null && af > 0) r.set(CaptureRequest.CONTROL_AF_REGIONS, regions);
    if (ae != null && ae > 0) r.set(CaptureRequest.CONTROL_AE_REGIONS, regions);

    r.set(CaptureRequest.CONTROL_MODE, blur ? CaptureRequest.CONTROL_MODE_USE_EXTENDED_SCENE_MODE
        : face ? CaptureRequest.CONTROL_MODE_USE_SCENE_MODE : CaptureRequest.CONTROL_MODE_AUTO);
    if (face) r.set(CaptureRequest.CONTROL_SCENE_MODE, CaptureRequest.CONTROL_SCENE_MODE_FACE_PRIORITY);
    if (blur) r.set(CaptureRequest.CONTROL_EXTENDED_SCENE_MODE, CaptureRequest.CONTROL_EXTENDED_SCENE_MODE_BOKEH_CONTINUOUS);
    if (flicker != null) r.set(CaptureRequest.CONTROL_AE_ANTIBANDING_MODE, flicker);
    // Electronic stabilization holds frames back to smooth motion; a webcam sits still and wants them now, unless asked.
    r.set(CaptureRequest.CONTROL_VIDEO_STABILIZATION_MODE, stabilization);
    for (Map.Entry<CaptureRequest.Key<?>, Object> key : keys.entrySet()) if (key.getValue() != null) setAny(r, key.getKey(), key.getValue());
  }

  /** {@code value} was typed from {@code key}'s own type. */
  @SuppressWarnings("unchecked")
  private static <T> void setAny(CaptureRequest.Builder r, CaptureRequest.Key<T> key, Object value) {
    r.set(key, (T) value);
  }

  /** The metering point as a sensor region, or one the camera ignores (weight 0) when none is set. A point is given in the upright picture, 0-1 from its top left; it's turned back to the sensor's way round, then widened by the aspect crop the stream takes from the sensor. Regions are in active-array coordinates of the zoomed view (Camera2 with zoom ratio), so zoom needs no mapping. */
  private MeteringRectangle region() {
    Rect array = c.get(CameraCharacteristics.SENSOR_INFO_ACTIVE_ARRAY_SIZE);
    int w = array.width(), h = array.height();
    if (pointX == null || pointY == null || pointFrame == null) return new MeteringRectangle(0, 0, w - 1, h - 1, MeteringRectangle.METERING_WEIGHT_DONT_CARE);
    double x = pointX.now, y = pointY.now, u, v;
    switch (pointTurns) {
      case 1: u = y; v = 1 - x; break;
      case 2: u = 1 - x; v = 1 - y; break;
      case 3: u = 1 - y; v = x; break;
      default: u = x; v = y;
    }
    double frameAspect = (double) pointFrame.getWidth() / pointFrame.getHeight(), arrayAspect = (double) w / h;
    double fx = frameAspect < arrayAspect ? frameAspect / arrayAspect : 1, fy = frameAspect > arrayAspect ? arrayAspect / frameAspect : 1;
    double cx = (0.5 + (u - 0.5) * fx) * w, cy = (0.5 + (v - 0.5) * fy) * h;
    double half = pointSize * Math.min(w * fx, h * fy) / 2;
    int left = (int) Math.max(0, cx - half), top = (int) Math.max(0, cy - half);
    int right = (int) Math.min(w - 1, cx + half), bottom = (int) Math.min(h - 1, cy + half);
    return new MeteringRectangle(left, top, Math.max(1, right - left), Math.max(1, bottom - top), MeteringRectangle.METERING_WEIGHT_MAX);
  }

  /** Android 16's color-temperature white balance (COLOR_CORRECTION_MODE_CCT), found by name so this builds against any SDK and runs on older phones without it. */
  private static final class Cct {
    @SuppressWarnings("unchecked")
    static Range<Integer> range(CameraCharacteristics c) {
      try {
        int mode = CaptureRequest.class.getField("COLOR_CORRECTION_MODE_CCT").getInt(null);
        int[] modes = c.get((CameraCharacteristics.Key<int[]>) CameraCharacteristics.class.getField("COLOR_CORRECTION_AVAILABLE_MODES").get(null));
        if (!has(modes, mode)) return null;
        return c.get((CameraCharacteristics.Key<Range<Integer>>) CameraCharacteristics.class.getField("COLOR_CORRECTION_COLOR_TEMPERATURE_RANGE").get(null));
      } catch (ReflectiveOperationException e) {
        return null;
      }
    }

    @SuppressWarnings("unchecked")
    static void apply(CaptureRequest.Builder r, int kelvin) {
      try {
        r.set(CaptureRequest.COLOR_CORRECTION_MODE, CaptureRequest.class.getField("COLOR_CORRECTION_MODE_CCT").getInt(null));
        r.set((CaptureRequest.Key<Integer>) CaptureRequest.class.getField("COLOR_CORRECTION_COLOR_TEMPERATURE").get(null), kelvin);
      } catch (ReflectiveOperationException e) {
        throw new IllegalStateException("color temperature went missing", e);
      }
    }
  }
}

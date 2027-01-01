import android.graphics.ImageFormat;
import android.hardware.camera2.CameraAccessException;
import android.hardware.camera2.CameraCaptureSession;
import android.hardware.camera2.CameraCharacteristics;
import android.hardware.camera2.CameraDevice;
import android.hardware.camera2.CameraManager;
import android.hardware.camera2.CameraMetadata;
import android.hardware.camera2.CaptureFailure;
import android.hardware.camera2.CaptureRequest;
import android.hardware.camera2.CaptureResult;
import android.hardware.camera2.DngCreator;
import android.hardware.camera2.TotalCaptureResult;
import android.hardware.camera2.params.BlackLevelPattern;
import android.hardware.camera2.params.OutputConfiguration;
import android.hardware.camera2.params.SessionConfiguration;
import android.hardware.camera2.params.StreamConfigurationMap;
import android.media.ExifInterface;
import android.media.Image;
import android.media.ImageReader;
import android.net.LocalServerSocket;
import android.net.LocalSocket;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.system.ErrnoException;
import android.system.Os;
import android.system.OsConstants;
import android.system.StructPollfd;
import android.util.Range;
import android.util.Size;
import android.view.Surface;
import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.lang.reflect.Method;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.channels.Channels;
import java.nio.channels.WritableByteChannel;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Consumer;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * One photo from a camera or lens: {@code HwioServer photo <id> <stream> <jpg|dng> <orient> <patience ms>} opens a camera for it ({@link #run}), once no other app holds it, the stdin line {@code photo} asks a run for one from a camera it streams ({@link #live}).
 * - Frames run until their results say exposure and focus have settled, {@code patience ms} at most, which is half of what the asker waits; the photo is then one {@code TEMPLATE_STILL_CAPTURE} in the same session, which keeps both.
 * - A size the camera won't configure or capture gives way to the next one down, and the asker is told.
 */
final class Still {
  static final String NAME = "photo";
  /** What {@code snap --photo} can ask for ({@code SNAP_FORMATS.photo} in core.ts). */
  private static final List<String> FORMATS = List.of("jpg", "dng");
  /** The top of the range Android's {@code JPEG_QUALITY} calls typical. */
  private static final byte JPEG_QUALITY = 95;

  /** One size the camera lists, in {@code format} ({@code ImageFormat}); {@code maximum}: only in its maximum-resolution pixel mode, each photosite read on its own (Android 12+). */
  private static final class Shot {
    final int format;
    final Size size;
    final boolean maximum;

    Shot(int format, Size size, boolean maximum) {
      this.format = format;
      this.size = size;
      this.maximum = maximum;
    }
  }

  /** One pixel under each color filter: the Bayer pattern {@code DngCreator} declares. */
  private static final Size PLAIN = new Size(1, 1);

  /** What takes the photo: a camera opened for it ({@link Alone}), or one that streams ({@code HwioServer.Device}). Each call waits until {@code deadline} at most ({@link #within}). */
  interface Source {
    /** A session that reaches {@code photo} too and runs, each of its frames' results going to {@code frames}; null when the camera won't run it. */
    CameraCaptureSession session(OutputConfiguration photo, Consumer<TotalCaptureResult> frames, long deadline) throws Exception;

    /** A still request with the camera's settings, aimed at nothing yet. */
    CaptureRequest.Builder still(long deadline) throws Exception;

    /** The camera is free of the photo: called once the picture is in, and again at the end, so more than once. */
    void resume();
  }

  private final Source source;
  private final HwioServer.Lens lens;
  /** The glass itself: for a lens inside a logical multi-camera, its own rather than the camera that opens. */
  private final CameraCharacteristics own;
  private final int turns;
  private final long patienceMs, deadline;
  private final Handler handler;
  /** What the asker should know of a photo it still gets. */
  private final Consumer<String> note;
  /** Whether the camera ran a session with the photo in it. */
  private boolean ran;
  /** The latest result of the frames that run beside the photo, in the camera's ordinary mode; null before the first. Set on the camera's thread. */
  private volatile TotalCaptureResult frame;

  private Still(Source source, HwioServer.Lens lens, CameraCharacteristics own, int rotation, long patienceMs, long deadline, Handler handler, Consumer<String> note) {
    this.source = source;
    this.lens = lens;
    this.own = own;
    this.patienceMs = patienceMs;
    this.deadline = deadline;
    this.handler = handler;
    this.note = note;
    turns = HwioServer.turns(lens, own.get(CameraCharacteristics.SENSOR_ORIENTATION), rotation);
  }

  /** When whoever asked with {@code patienceMs} has given up, on {@code System.nanoTime}'s clock: it is half of what they wait. */
  static long deadline(long patienceMs) {
    // Bounded, so the longest wait anyone types doesn't wrap around into the past.
    return System.nanoTime() + Math.min(Long.MAX_VALUE / 2, TimeUnit.MILLISECONDS.toNanos(2 * patienceMs));
  }

  private static long leftMs(long deadline) {
    return Math.max(0, TimeUnit.NANOSECONDS.toMillis(deadline - System.nanoTime()));
  }

  /** {@code answer} by {@code deadline}, or what it failed with. */
  static <T> T within(Future<T> answer, long deadline) throws Exception {
    try {
      return answer.get(leftMs(deadline), TimeUnit.MILLISECONDS);
    } catch (ExecutionException e) {
      throw e.getCause() instanceof Exception ? (Exception) e.getCause() : e;
    }
  }

  /** {@code HwioServer photo}: the file goes to {@code out}, stdout ({@code SERVER.photoArgs} in core.ts). Exit 3: this camera can't give what was asked; 1: it failed, or another app took it. Either way stderr's last line is why. */
  static void run(String[] args, FileOutputStream out) {
    try {
      String name = args[2], format = args[3];
      if (!FORMATS.contains(format)) HwioServer.fail(HwioServer.EXIT_UNSUPPORTED, "a photo is " + String.join(" or ", FORMATS) + ", not " + format);
      HandlerThread thread = new HandlerThread("photo");
      thread.start();
      Handler handler = new Handler(thread.getLooper());
      HwioServer.Orientation orientation = new HwioServer.Orientation(handler, args[4]);
      CameraManager manager = HwioServer.cameraManager();
      List<HwioServer.Lens> lenses = HwioServer.lenses(manager);
      if (lenses.isEmpty()) HwioServer.fail(1, "the camera service is restarting (it lists no cameras); take the photo again in a few seconds");
      HwioServer.Lens lens = HwioServer.named(lenses, name);
      CameraCharacteristics own = manager.getCameraCharacteristics(lens.physical == null ? lens.id : lens.physical);
      long deadline = deadline(Long.parseLong(args[5]));
      List<Shot> shots = shots(own, format);
      if (shots.isEmpty()) HwioServer.fail(HwioServer.EXIT_UNSUPPORTED, lacking(name, own, format));
      Alone alone = new Alone(manager, lens, own, handler);
      alone.open(manager);
      // Half of what a wait for the camera left, so the photo still makes the deadline.
      Still still = new Still(alone, lens, own, orientation.initial(), leftMs(deadline) / 2, deadline, handler, System.err::println);
      for (Shot shot : shots) {
        if (still.take(shot, out)) HwioServer.exit(0);
        still.missed(shot);
      }
      HwioServer.fail(1, name + " gave no " + format + " at any size it lists"
          + (lens.physical == null ? "" : "; `" + lens.facing + "` is the camera it is part of"));
    } catch (Exception e) {
      HwioServer.fail(1, "photo failed: " + e);
    }
  }

  /**
   * One photo from {@code lens} while {@code source} streams it, turned for {@code orient}, to {@code reply}: of the sizes {@link #photos} lists, never a smaller one in their place.
   * - Runs on a thread of its own, and ends in a reply whatever happens: the streams must outlive a photo that fails.
   */
  static void live(Source source, HwioServer.Lens lens, String format, String orient, long patienceMs, Handler handler, Reply reply) {
    try {
      if (!FORMATS.contains(format)) throw new IllegalArgumentException("a photo is " + String.join(" or ", FORMATS) + ", not " + format);
      // Queued behind another photo until nobody waited: its streams are left alone.
      if (leftMs(reply.deadline) == 0) throw new TimeoutException();
      CameraCharacteristics own = HwioServer.cameraManager().getCameraCharacteristics(lens.physical == null ? lens.id : lens.physical);
      List<Shot> shots = shots(own, format);
      if (shots.isEmpty()) {
        reply.say("failed " + lacking(lens.name, own, format));
        return;
      }
      // `follow` keeps its sensor on; a photo reads the phone's turn once.
      int rotation = new HwioServer.Orientation(handler, orient.equals("follow") ? "auto" : orient).initial();
      Still still = new Still(source, lens, own, rotation, patienceMs, reply.deadline, handler, text -> reply.say("note " + text));
      List<Size> listed = new ArrayList<>();
      for (Shot shot : listed(shots)) listed.add(shot.size);
      try {
        for (Shot shot : shots) {
          if (!listed.contains(shot.size)) continue;
          if (still.take(shot, reply)) {
            reply.close();
            reply.say("done " + reply.sent);
            return;
          }
          still.missed(shot);
        }
      } finally {
        source.resume();
      }
      reply.say("failed " + (still.ran ? lens.name + " gave no full-size " + format + " beside what this phone streams" : "this phone's camera can't add a full-size " + format + " from " + lens.name + " to what it streams")
          + ": stream it smaller (--size), or `hwio off` the phone's cameras and take it then, or leave out --photo for a frame of the video");
    } catch (TimeoutException late) {
      reply.say("failed " + lens.name + " gave no photo in the time there was: raise --timeout");
    } catch (Throwable e) {
      reply.say("failed " + lens.name + " photo failed: " + e);
    } finally {
      reply.close();
    }
  }

  /** The answer to one {@code photo} line ({@code SERVER.photoSaid} in core.ts): stdout says how it goes, and the file goes out on a socket of its own, which opens at the first byte. */
  static final class Reply extends OutputStream {
    private final String id, socketName;
    private final long deadline;
    private LocalSocket reader;
    private long sent;

    Reply(String id, String socketName, long deadline) {
      this.id = id;
      this.socketName = socketName;
      this.deadline = deadline;
    }

    void say(String what) {
      HwioServer.say(NAME + " " + id + " " + what.replaceAll("\\s+", " "));
    }

    @Override
    public void write(int one) throws IOException {
      write(new byte[] {(byte) one}, 0, 1);
    }

    @Override
    public void write(byte[] bytes, int offset, int length) throws IOException {
      if (reader == null) reader = accept();
      reader.getOutputStream().write(bytes, offset, length);
      sent += length;
    }

    private LocalSocket accept() throws IOException {
      LocalServerSocket server = new LocalServerSocket(socketName);
      try {
        say("ready");
        StructPollfd arrival = new StructPollfd();
        arrival.fd = server.getFileDescriptor();
        arrival.events = (short) OsConstants.POLLIN;
        int left = (int) Math.min(Integer.MAX_VALUE, leftMs(deadline));
        if (Os.poll(new StructPollfd[] {arrival}, left) == 0) throw new IOException("nobody came for it");
        LocalSocket client = server.accept();
        // A reader that stops reading would hold the next photo up. 0 would mean no limit.
        client.setSoTimeout(Math.max(1, left));
        return client;
      } catch (ErrnoException e) {
        throw new IOException(e);
      } finally {
        server.close();
      }
    }

    @Override
    public void close() {
      try {
        if (reader != null) reader.close();
      } catch (IOException ignored) {
        // Gone already: what it read is checked against `sent`.
      }
    }
  }

  private static long area(Size size) {
    return (long) size.getWidth() * size.getHeight();
  }

  /** What {@code HwioServer list} tells of {@code own}'s photos: each format's {@link #listed} sizes. */
  static JSONArray photos(CameraCharacteristics own) throws JSONException {
    JSONArray photos = new JSONArray();
    for (String format : FORMATS)
      for (Shot shot : listed(shots(own, format))) photos.put(new JSONObject().put("format", format).put("size", shot.size.toString()).put("maximumResolution", shot.maximum));
    return photos;
  }

  /** The full size of {@code shots}, largest first, and before it the maximum-resolution mode's largest where that is larger still. */
  private static List<Shot> listed(List<Shot> shots) {
    List<Shot> listed = new ArrayList<>();
    for (Shot shot : shots) {
      if (!shot.maximum || listed.isEmpty()) listed.add(shot);
      if (!shot.maximum) break;
    }
    return listed;
  }

  /** Why {@code name} gives no {@code format} at all. */
  private static String lacking(String name, CameraCharacteristics own, String format) {
    return name + " has no " + format + " output; it gives " + (format.equals("dng") && !shots(own, "jpg").isEmpty() ? "jpg" : "no photos");
  }

  /** Every size {@code own}'s glass gives {@code format} at, largest first; of one size, the ordinary mode before the maximum-resolution one and 16-bit raw before packed. Maximum-resolution raw only where the camera tells how many pixels each color filter covers ({@link Samples#filters}). */
  private static List<Shot> shots(CameraCharacteristics own, String format) {
    List<Shot> shots = new ArrayList<>();
    for (int layout : format.equals("dng") ? new int[] {ImageFormat.RAW_SENSOR, ImageFormat.RAW10} : new int[] {ImageFormat.JPEG}) {
      add(shots, own.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP), layout, false);
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && (layout == ImageFormat.JPEG || own.get(CameraCharacteristics.SENSOR_INFO_BINNING_FACTOR) != null)) add(shots, own.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP_MAXIMUM_RESOLUTION), layout, true);
    }
    shots.sort((x, y) -> area(x.size) != area(y.size) ? Long.compare(area(y.size), area(x.size)) : Boolean.compare(x.maximum, y.maximum));
    return shots;
  }

  private static void add(List<Shot> shots, StreamConfigurationMap map, int format, boolean maximum) {
    if (map == null) return;
    for (Size[] sizes : new Size[][] {map.getOutputSizes(format), map.getHighResolutionOutputSizes(format)})
      if (sizes != null) for (Size size : sizes) shots.add(new Shot(format, size, maximum));
  }

  private void missed(Shot shot) {
    note.accept(lens.name + " gave no " + (shot.format == ImageFormat.JPEG ? "jpg" : "dng") + " at " + shot.size + (shot.format == ImageFormat.RAW10 ? " from its packed raw" : ""));
  }

  /** Takes the photo at {@code shot} and writes it; false when the camera won't at that size, nothing written. Exposure and focus under a flickering light or in the dark may never settle: past {@link #patienceMs} a photo beats none. */
  private boolean take(Shot shot, OutputStream out) throws Exception {
    try (ImageReader reader = ImageReader.newInstance(shot.size.getWidth(), shot.size.getHeight(), shot.format, 1)) {
      OutputConfiguration photo = new OutputConfiguration(reader.getSurface());
      if (shot.maximum) photo.addSensorPixelModeUsed(CameraMetadata.SENSOR_PIXEL_MODE_MAXIMUM_RESOLUTION);
      if (lens.physical != null) photo.setPhysicalCameraId(lens.physical);
      CountDownLatch settled = new CountDownLatch(1);
      AtomicReference<String> waiting = new AtomicReference<>("a first frame");
      CameraCaptureSession session = source.session(photo, result -> {
        frame = result;
        String left = unsettled(result);
        if (left.isEmpty()) settled.countDown();
        else waiting.set(left);
      }, deadline);
      if (session == null) return false;
      ran = true;
      if (!settled.await(patienceMs, TimeUnit.MILLISECONDS))
        note.accept(lens.name + " had not settled after " + patienceMs / 1000.0 + " s, waiting on " + waiting.get() + ": photo taken anyway");
      CompletableFuture<Image> arrived = new CompletableFuture<>();
      reader.setOnImageAvailableListener(from -> arrived.complete(from.acquireNextImage()), handler);
      TotalCaptureResult result = within(capture(session, reader.getSurface(), shot, arrived), deadline);
      try (Image image = result == null ? null : within(arrived, deadline)) {
        if (image == null) return false;
        source.resume();
        return write(shot, image, result, out);
      }
    } catch (IllegalArgumentException refused) {
      // How Android turns down a session or a request this camera can't run.
      return false;
    }
  }

  /** Whether {@code own}'s glass can be focused: a fixed-focus lens ({@code LENS_INFO_MINIMUM_FOCUS_DISTANCE} 0) has no focus to wait for, whatever modes it lists. */
  private static boolean focuses(CameraCharacteristics own) {
    Float nearest = own.get(CameraCharacteristics.LENS_INFO_MINIMUM_FOCUS_DISTANCE);
    if (nearest != null && nearest == 0) return false;
    for (int mode : own.get(CameraCharacteristics.CONTROL_AF_AVAILABLE_MODES)) if (mode == CameraMetadata.CONTROL_AF_MODE_CONTINUOUS_PICTURE) return true;
    return false;
  }

  /** What of the frame's exposure and focus is still on its way, each with its state; empty once neither is. A scan that ended without focus has settled too: the lens found nothing to focus on. So has a focus the camera doesn't keep itself, set by hand on its stream: its state stays inactive. */
  private String unsettled(TotalCaptureResult result) {
    List<String> left = new ArrayList<>();
    CaptureResult exposure = telling(result, CaptureResult.CONTROL_AE_STATE);
    if (!Controls.exposed(exposure))
      left.add("exposure (" + (exposure.get(CaptureResult.CONTROL_AE_STATE) == CaptureResult.CONTROL_AE_STATE_INACTIVE ? "inactive" : "searching") + ")");
    Integer focus = telling(result, CaptureResult.CONTROL_AF_STATE).get(CaptureResult.CONTROL_AF_STATE);
    Integer mode = result.get(CaptureResult.CONTROL_AF_MODE);
    boolean kept = mode == null || mode == CaptureResult.CONTROL_AF_MODE_CONTINUOUS_PICTURE || mode == CaptureResult.CONTROL_AF_MODE_CONTINUOUS_VIDEO;
    if (kept && focuses(own) && focus != null && (focus == CaptureResult.CONTROL_AF_STATE_INACTIVE
        || focus == CaptureResult.CONTROL_AF_STATE_PASSIVE_SCAN || focus == CaptureResult.CONTROL_AF_STATE_ACTIVE_SCAN))
      left.add("focus (" + (focus == CaptureResult.CONTROL_AF_STATE_INACTIVE ? "inactive" : "scanning") + ")");
    return String.join(" and ", left);
  }

  /** The result that says {@code key} of this glass: a multi-camera's own speaks for whichever of its lenses leads. */
  private CaptureResult telling(TotalCaptureResult result, CaptureResult.Key<?> key) {
    CaptureResult physical = lens.physical == null ? null : result.getPhysicalCameraResults().get(lens.physical);
    return physical != null && physical.get(key) != null ? physical : result;
  }

  /** Captures into {@code photo}; null when the camera failed it. {@code arrived} completes null should the picture be lost after. */
  private CompletableFuture<TotalCaptureResult> capture(CameraCaptureSession session, Surface photo, Shot shot, CompletableFuture<Image> arrived) throws Exception {
    CompletableFuture<TotalCaptureResult> taken = new CompletableFuture<>();
    CaptureRequest.Builder request = source.still(deadline);
    request.addTarget(photo);
    if (shot.maximum) request.set(CaptureRequest.SENSOR_PIXEL_MODE, CameraMetadata.SENSOR_PIXEL_MODE_MAXIMUM_RESOLUTION);
    if (shot.format == ImageFormat.JPEG) {
      request.set(CaptureRequest.JPEG_ORIENTATION, turns * 90);
      request.set(CaptureRequest.JPEG_QUALITY, JPEG_QUALITY);
    } else {
      // The DNG carries it, so a raw editor can even out the lens's dark corners.
      request.set(CaptureRequest.STATISTICS_LENS_SHADING_MAP_MODE, CaptureRequest.STATISTICS_LENS_SHADING_MAP_MODE_ON);
    }
    session.capture(request.build(), new CameraCaptureSession.CaptureCallback() {
      @Override
      public void onCaptureCompleted(CameraCaptureSession session, CaptureRequest request, TotalCaptureResult result) {
        taken.complete(result);
      }

      @Override
      public void onCaptureFailed(CameraCaptureSession session, CaptureRequest request, CaptureFailure failure) {
        taken.complete(null);
      }

      @Override
      public void onCaptureBufferLost(CameraCaptureSession session, CaptureRequest request, Surface target, long frame) {
        arrived.complete(null);
      }
    }, handler);
    return taken;
  }

  /** Writes the photo; false when no DNG can be made of it, nothing written. */
  private boolean write(Shot shot, Image image, TotalCaptureResult result, OutputStream out) throws IOException {
    Image.Plane plane = image.getPlanes()[0];
    if (shot.format == ImageFormat.JPEG) {
      ByteBuffer bytes = plane.getBuffer();
      WritableByteChannel channel = Channels.newChannel(out);
      while (bytes.hasRemaining()) channel.write(bytes);
      return true;
    }
    Samples samples = new Samples(plane, shot, own.get(CameraCharacteristics.SENSOR_INFO_WHITE_LEVEL));
    if (shot.maximum) {
      samples.filter = samples.filters(own.get(CameraCharacteristics.SENSOR_INFO_BINNING_FACTOR));
      if (samples.filter == null) {
        note.accept(lens.name + "'s " + shot.size + " raw doesn't show which pixels share a color filter, so a dng of it could have wrong colors: more light may help");
        return false;
      }
    }
    int[] upright = {ExifInterface.ORIENTATION_NORMAL, ExifInterface.ORIENTATION_ROTATE_90, ExifInterface.ORIENTATION_ROTATE_180, ExifInterface.ORIENTATION_ROTATE_270};
    // Not closed: that would close `out`, which the next size down still needs when this one is refused.
    BufferedOutputStream buffered = new BufferedOutputStream(out);
    Leveled leveled = shot.maximum && samples.shift > 0 ? new Leveled(buffered, samples, ordinaryBlack()) : null;
    try (DngCreator dng = new DngCreator(shot.maximum ? maximumResolution() : own, telling(result, CaptureResult.SENSOR_NEUTRAL_COLOR_POINT))) {
      dng.setOrientation(upright[turns]);
      if (shot.format == ImageFormat.RAW_SENSOR && samples.filter.equals(PLAIN)) dng.writeImage(buffered, image);
      else dng.writeInputStream(leveled == null ? buffered : leveled, shot.size, samples, 0);
    } catch (ReflectiveOperationException | IllegalArgumentException | IllegalStateException | AssertionError refused) {
      // DngCreator checks the size and the metadata before it writes a byte, and throws an IOException for what fails after.
      note.accept(lens.name + "'s " + shot.size + " raw makes no dng: " + refused);
      return false;
    }
    String doubt = leveled == null ? null : leveled.finish();
    if (doubt != null) note.accept(lens.name + "'s " + shot.size + " dng may tell its black level wrong, and so look tinted: " + doubt);
    buffered.flush();
    return true;
  }

  /**
   * The black level of the camera's ordinary mode as a share of its white level, averaged over its colors; null when it tells neither the last frame's nor a fixed one.
   * - The larger of the two: a level counted in fewer bits than the white level beside it reads as too small a share.
   */
  private Double ordinaryBlack() {
    Integer white = own.get(CameraCharacteristics.SENSOR_INFO_WHITE_LEVEL);
    TotalCaptureResult last = frame;
    CaptureResult ordinary = last == null ? null : telling(last, CaptureResult.SENSOR_DYNAMIC_BLACK_LEVEL);
    float[] dynamic = ordinary == null ? null : ordinary.get(CaptureResult.SENSOR_DYNAMIC_BLACK_LEVEL);
    Integer dynamicWhite = ordinary == null ? null : ordinary.get(CaptureResult.SENSOR_DYNAMIC_WHITE_LEVEL);
    BlackLevelPattern fixed = own.get(CameraCharacteristics.SENSOR_BLACK_LEVEL_PATTERN);
    if (dynamic == null && fixed == null) return null;
    double ofFrame = 0, ofCamera = 0;
    for (int i = 0; i < 4; i++) {
      if (dynamic != null) ofFrame += dynamic[i] / 4.0 / (dynamicWhite == null ? white : dynamicWhite);
      if (fixed != null) ofCamera += fixed.getOffsetForIndex(i % 2, i / 2) / 4.0 / white;
    }
    return Math.max(ofFrame, ofCamera);
  }

  /** {@code own} with the maximum-resolution mode's sensor sizes as its ordinary ones. {@code DngCreator} looks those up itself only for a camera with the {@code ULTRA_HIGH_RESOLUTION_SENSOR} capability, and refuses the size from one that lists the mode without it. Through Android's hidden setters: the SDK has none. */
  private CameraCharacteristics maximumResolution() throws ReflectiveOperationException {
    Object metadata = CameraCharacteristics.class.getMethod("getNativeCopy").invoke(own);
    Method set = metadata.getClass().getMethod("set", CameraCharacteristics.Key.class, Object.class);
    set.invoke(metadata, CameraCharacteristics.SENSOR_INFO_PIXEL_ARRAY_SIZE, own.get(CameraCharacteristics.SENSOR_INFO_PIXEL_ARRAY_SIZE_MAXIMUM_RESOLUTION));
    set.invoke(metadata, CameraCharacteristics.SENSOR_INFO_PRE_CORRECTION_ACTIVE_ARRAY_SIZE, own.get(CameraCharacteristics.SENSOR_INFO_PRE_CORRECTION_ACTIVE_ARRAY_SIZE_MAXIMUM_RESOLUTION));
    return CameraCharacteristics.class.getConstructor(metadata.getClass()).newInstance(metadata);
  }

  /** A camera opened for a photo: a small preview runs until it is taken, and the process ends with it. */
  private static final class Alone implements Source {
    /** About the size the preview runs at, well inside the 1080p Camera2 guarantees beside a camera's largest photo: only its frames' results are read. */
    private static final Size PREVIEW = new Size(640, 480);
    private final HwioServer.Lens lens;
    /** The camera that opens, and the glass itself: the same, but for a lens inside a logical multi-camera. */
    private final CameraCharacteristics opened, own;
    private final Handler handler;
    private final ImageReader preview;
    private CameraDevice camera;
    /** Waiting for another app to let go of the camera; read and set on the handler's thread. */
    private boolean waiting;

    Alone(CameraManager manager, HwioServer.Lens lens, CameraCharacteristics own, Handler handler) throws CameraAccessException {
      this.lens = lens;
      this.own = own;
      this.handler = handler;
      opened = manager.getCameraCharacteristics(lens.id);
      Size small = null;
      for (Size size : own.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP).getOutputSizes(ImageFormat.YUV_420_888))
        if (small == null || Math.abs(area(size) - area(PREVIEW)) < Math.abs(area(small) - area(PREVIEW))) small = size;
      preview = ImageReader.newInstance(small.getWidth(), small.getHeight(), ImageFormat.YUV_420_888, 2);
      // Emptied as it fills: a full reader stops the camera.
      preview.setOnImageAvailableListener(reader -> {
        Image image = reader.acquireLatestImage();
        if (image != null) image.close();
      }, handler);
    }

    /** Opens the camera, once any other app that has it lets go. */
    void open(CameraManager manager) throws InterruptedException {
      CountDownLatch ready = new CountDownLatch(1);
      handler.post(() -> open(manager, ready));
      ready.await();
    }

    /** On the handler's thread, as its callbacks are: Android tells one refusal twice, as {@code onError} and as an exception, and in turn they start one wait. */
    private void open(CameraManager manager, CountDownLatch ready) {
      try {
        manager.openCamera(lens.id, new CameraDevice.StateCallback() {
          @Override
          public void onOpened(CameraDevice device) {
            camera = device;
            HwioServer.OPEN.add(device);
            ready.countDown();
          }

          @Override
          public void onDisconnected(CameraDevice device) {
            HwioServer.fail(1, lens.name + " camera taken by another app before the photo was; take it again");
          }

          @Override
          public void onError(CameraDevice device, int error) {
            if (error == ERROR_CAMERA_IN_USE && camera == null) awaitFree(manager, ready);
            else HwioServer.fail(1, error == ERROR_MAX_CAMERAS_IN_USE ? crowded() : lens.name + " camera error " + error);
          }
        }, handler);
      } catch (CameraAccessException e) {
        if (e.getReason() == CameraAccessException.MAX_CAMERAS_IN_USE) HwioServer.fail(1, crowded());
        if (e.getReason() == CameraAccessException.CAMERA_IN_USE) awaitFree(manager, ready);
        else HwioServer.fail(1, "photo failed: " + e);
      } catch (RuntimeException e) {
        HwioServer.fail(1, "photo failed: " + e);
      }
    }

    private void awaitFree(CameraManager manager, CountDownLatch ready) {
      if (waiting) return;
      waiting = true;
      HwioServer.whenFree(manager, lens.id, handler, lens.name, "taking the photo", () -> {
        waiting = false;
        open(manager, ready);
      });
    }

    /** Not waited out: this camera is free itself, so nothing tells when the other one is. */
    private String crowded() {
      return lens.name + " can't open beside another camera an app has open; close that app, then take the photo again";
    }

    @Override
    public CameraCaptureSession session(OutputConfiguration photo, Consumer<TotalCaptureResult> frames, long deadline) throws Exception {
      CompletableFuture<CameraCaptureSession> configured = new CompletableFuture<>();
      OutputConfiguration shown = new OutputConfiguration(preview.getSurface());
      if (lens.physical != null) shown.setPhysicalCameraId(lens.physical);
      camera.createCaptureSession(new SessionConfiguration(SessionConfiguration.SESSION_REGULAR, List.of(shown, photo), handler::post, new CameraCaptureSession.StateCallback() {
        @Override
        public void onConfigured(CameraCaptureSession session) {
          configured.complete(session);
        }

        @Override
        public void onConfigureFailed(CameraCaptureSession session) {
          configured.complete(null);
        }
      }));
      CameraCaptureSession session = within(configured, deadline);
      if (session == null) return null;
      CaptureRequest.Builder request = request(CameraDevice.TEMPLATE_PREVIEW);
      request.addTarget(preview.getSurface());
      session.setRepeatingRequest(request.build(), new CameraCaptureSession.CaptureCallback() {
        @Override
        public void onCaptureCompleted(CameraCaptureSession session, CaptureRequest request, TotalCaptureResult result) {
          frames.accept(result);
        }
      }, handler);
      return session;
    }

    @Override
    public CaptureRequest.Builder still(long deadline) throws CameraAccessException {
      return request(CameraDevice.TEMPLATE_STILL_CAPTURE);
    }

    @Override
    public void resume() {}

    /** A request in {@code template}; a lens inside a multi-camera at the camera's widest zoom, where it shows its whole sensor ({@code Device.rawZoom}). */
    private CaptureRequest.Builder request(int template) throws CameraAccessException {
      CaptureRequest.Builder request = camera.createCaptureRequest(template);
      Range<Float> zoom = opened.get(CameraCharacteristics.CONTROL_ZOOM_RATIO_RANGE);
      if (lens.physical != null && zoom != null) request.set(CaptureRequest.CONTROL_ZOOM_RATIO, zoom.getLower());
      if (focuses(own)) request.set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE);
      return request;
    }
  }

  /**
   * A DNG on its way to {@code out}, its black level counted on the scale of {@code samples}, which are shifted up to the white level.
   * - Android doesn't say whether a maximum-resolution result counts it in the packed 10 bits, and one phone does: 64, in a file whose black pixels are at 256. So pixels that go down to the level as told keep it ({@link Samples#reach}); a frame with nothing that dark can't tell, and the ordinary mode's level decides, each as a share of its own white level: 64 of 1023 is 256 of 4095.
   * - In the file's own bytes, which {@code DngCreator} starts with its tags: correcting the result through Android's hidden setters raised no error and left that phone's file as it was.
   */
  private static final class Leveled extends OutputStream {
    /** TIFF's numbers for the tag and for a fraction of two 32-bit numbers. */
    private static final int BLACK_LEVEL = 50714, RATIONAL = 5;
    private static final int HEADER_BYTES = 8, ENTRY_BYTES = 12, RATIONAL_BYTES = 8;
    private final OutputStream out;
    private final Samples samples;
    /** The file so far, until its black level has come; null from then on. */
    private ByteArrayOutputStream held = new ByteArrayOutputStream();
    /** The ordinary mode's black level as a share of its white level; null when the camera tells none. */
    private final Double ordinary;
    /** Why the black level sent on may be wrong; null when nothing says so. */
    private String doubt = "hwio found none to correct in the file";

    Leveled(OutputStream out, Samples samples, Double ordinary) {
      this.out = out;
      this.samples = samples;
      this.ordinary = ordinary;
    }

    @Override
    public void write(int one) throws IOException {
      write(new byte[] {(byte) one}, 0, 1);
    }

    @Override
    public void write(byte[] bytes, int offset, int length) throws IOException {
      if (held == null) {
        out.write(bytes, offset, length);
        return;
      }
      held.write(bytes, offset, length);
      byte[] file = held.toByteArray();
      if (level(file)) release(file);
    }

    /** Sends on what is still held, and gives {@link #doubt}. */
    String finish() throws IOException {
      if (held != null) release(held.toByteArray());
      return doubt;
    }

    private void release(byte[] file) throws IOException {
      held = null;
      out.write(file);
    }

    /** Corrects the black level in {@code file}, the start of one; false while more of it is needed. */
    private boolean level(byte[] file) {
      if (file.length < HEADER_BYTES) return false;
      ByteBuffer tiff = ByteBuffer.wrap(file).order(file[0] == 'I' ? ByteOrder.LITTLE_ENDIAN : ByteOrder.BIG_ENDIAN);
      int tags = tiff.getInt(4);
      if (file.length < tags + 2) return false;
      int count = tiff.getShort(tags) & 0xffff;
      if (file.length < tags + 2 + count * ENTRY_BYTES) return false;
      for (int entry = tags + 2; entry < tags + 2 + count * ENTRY_BYTES; entry += ENTRY_BYTES) {
        if ((tiff.getShort(entry) & 0xffff) != BLACK_LEVEL || tiff.getShort(entry + 2) != RATIONAL) continue;
        int levels = tiff.getInt(entry + 4), at = tiff.getInt(entry + 8);
        if (file.length < at + levels * RATIONAL_BYTES) return false;
        double told = 0;
        for (int i = 0; i < levels; i++) told += (double) tiff.getInt(at + i * RATIONAL_BYTES) / tiff.getInt(at + i * RATIONAL_BYTES + 4) / levels;
        if (!asTold(told))
          for (int i = 0; i < levels; i++) tiff.putInt(at + i * RATIONAL_BYTES, tiff.getInt(at + i * RATIONAL_BYTES) << samples.shift);
      }
      return true;
    }

    /** Whether {@code told} is on the samples' scale already; sets {@link #doubt}. */
    private boolean asTold(double told) {
      doubt = null;
      if (told == 0 || samples.reach(told)) return true;
      if (ordinary == null) {
        doubt = String.format(Locale.ROOT, "the camera told %.2f, and neither it nor the photo shows on which scale; it is written %d times that", told, 1 << samples.shift);
        return false;
      }
      double share = told / samples.white;
      return Math.abs(share - ordinary) <= Math.abs(share * (1 << samples.shift) - ordinary);
    }
  }

  /**
   * A raw image as the little-endian 16-bit samples {@code DngCreator} reads, a row at a time: all of 8160x6144 would be 100 MB of heap.
   * - {@code RAW10} packs four pixels in five bytes: the high 8 bits of each, then the low 2 bits of all four, the first pixel's lowest.
   * - A DNG carries the camera's one white level, so where that is past 10 bits the packed samples are shifted up to it.
   * - Where a {@link #filter} covers several pixels, they trade places within each 2x2 filters to lie in the plain Bayer pattern, every value kept: {@code DngCreator} declares no other, and LibRaw opens a declared 4x4 pattern in wrong colors.
   */
  private static final class Samples extends InputStream {
    /** How much closer the pixels must fit one layout than the other: simulated frames averaging one level above black fit the right one over 1000 times closer, and black ones fit both alike. */
    private static final int CLEARLY = 10;
    private final ByteBuffer raw;
    private final Integer white;
    private final int stride, rows, shift;
    private final boolean packed;
    private final byte[] from, samples;
    private final int[] line;
    /** The pixels under one color filter. */
    private Size filter = PLAIN;
    private int row, at;

    Samples(Image.Plane plane, Shot shot, Integer white) {
      raw = plane.getBuffer().duplicate();
      this.white = white;
      stride = plane.getRowStride();
      rows = shot.size.getHeight();
      packed = shot.format == ImageFormat.RAW10;
      shift = white == null || !packed ? 0 : Math.max(0, Integer.SIZE - Integer.numberOfLeadingZeros(white) - 10);
      line = new int[shot.size.getWidth()];
      from = new byte[packed ? line.length / 4 * 5 : line.length * 2];
      samples = new byte[line.length * 2];
      at = samples.length;
    }

    /**
     * The pixels under one color filter as this frame shows them: {@code group}, or 1x1 when the camera has rearranged them; null when it can't be told.
     * - Android says which only of a camera with the {@code ULTRA_HIGH_RESOLUTION_SENSOR} capability, and others list the mode too.
     * - Over a whole frame, pixels under one color average the same, and those under another don't.
     */
    Size filters(Size group) {
      if (group.equals(PLAIN)) return PLAIN;
      int across = group.getWidth() * 2, down = group.getHeight() * 2;
      if (line.length % across != 0 || rows % down != 0) return null;
      long[][] sums = new long[down][across];
      for (int y = 0; y < rows; y++) {
        load(y);
        for (int x = 0; x < line.length; x++) sums[y % down][x % across] += line[x];
      }
      double[][] means = new double[down][across];
      for (int y = 0; y < down; y++) for (int x = 0; x < across; x++) means[y][x] = sums[y][x] / ((double) line.length / across * (rows / down));
      double asPlain = misfit(means, PLAIN), asGroup = misfit(means, group);
      return asGroup * CLEARLY < asPlain ? group : asPlain * CLEARLY < asGroup ? PLAIN : null;
    }

    /** Whether the pixels go down to {@code black} as it is, rather than to {@code black} shifted as they are: more than one in a hundred lies nearer it. Of the pixels sampled from the one frame measured, black at 256, none was below 228. False too for a frame with nothing dark in it. */
    boolean reach(double black) {
      double between = (black + black * (1 << shift)) / 2;
      long below = 0;
      for (int y = 0; y < rows; y++) {
        load(y);
        for (int sample : line) if (sample < between) below++;
      }
      return below * 100 > (long) rows * line.length;
    }

    /** How far {@code means} lie from their own color's, were each filter to cover {@code filter} pixels: summed squares. */
    private static double misfit(double[][] means, Size filter) {
      double[] sums = new double[4], squares = new double[4];
      for (int y = 0; y < means.length; y++)
        for (int x = 0; x < means[y].length; x++) {
          int color = y / filter.getHeight() % 2 * 2 + x / filter.getWidth() % 2;
          sums[color] += means[y][x];
          squares[color] += means[y][x] * means[y][x];
        }
      double misfit = 0;
      for (int color = 0; color < 4; color++) misfit += squares[color] - sums[color] * sums[color] * 4 / (means.length * means[0].length);
      return misfit;
    }

    @Override
    public int read(byte[] into, int offset, int length) {
      if (at == samples.length) {
        if (row == rows) return -1;
        load(source(row++, filter.getHeight()));
        for (int x = 0; x < line.length; x++) {
          int sample = line[source(x, filter.getWidth())];
          samples[x * 2] = (byte) sample;
          samples[x * 2 + 1] = (byte) (sample >> 8);
        }
        at = 0;
      }
      int count = Math.min(length, samples.length - at);
      System.arraycopy(samples, at, into, offset, count);
      at += count;
      return count;
    }

    @Override
    public int read() {
      byte[] one = new byte[1];
      return read(one, 0, 1) < 0 ? -1 : one[0] & 0xff;
    }

    /** Where the pixel for {@code place} of a plain Bayer row or column lies, when each filter covers {@code covered} of them. */
    private static int source(int place, int covered) {
      int within = place % (covered * 2);
      return place - within + within % 2 * covered + within / 2;
    }

    /** Reads row {@code y}, as the sensor gave it, into {@link #line}. */
    private void load(int y) {
      raw.position(y * stride);
      raw.get(from);
      for (int x = 0; x < line.length; x++) {
        int group = x / 4 * 5, place = x % 4;
        line[x] = packed ? ((from[group + place] & 0xff) << 2 | from[group + 4] >> place * 2 & 3) << shift : (from[x * 2] & 0xff) | (from[x * 2 + 1] & 0xff) << 8;
      }
    }
  }
}

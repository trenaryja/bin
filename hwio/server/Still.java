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
import android.hardware.camera2.params.OutputConfiguration;
import android.hardware.camera2.params.SessionConfiguration;
import android.hardware.camera2.params.StreamConfigurationMap;
import android.media.ExifInterface;
import android.media.Image;
import android.media.ImageReader;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.util.Range;
import android.util.Size;
import android.view.Surface;
import java.io.BufferedOutputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.lang.reflect.Method;
import java.nio.ByteBuffer;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * {@code HwioServer photo <stream> <jpg|dng> <orient> <patience ms>}: one photo from a camera or lens at the largest size it lists, the file alone on stdout ({@code SERVER.photoArgs} in core.ts).
 * - A small preview runs until the frames' results say exposure and focus have settled, {@code patience ms} at most; the photo is then one {@code TEMPLATE_STILL_CAPTURE} in the same session, which keeps both.
 * - A size the camera won't configure or capture gives way to the next one down, said on stderr.
 * - Exit 3: this camera can't give what was asked; 1: it was busy or failed. Either way stderr's last line is why.
 */
final class Still {
  static final String NAME = "photo";
  /** What {@code snap --photo} can ask for ({@code SNAP_FORMATS.photo} in core.ts). */
  private static final List<String> FORMATS = List.of("jpg", "dng");
  /** The top of the range Android's {@code JPEG_QUALITY} calls typical. */
  private static final byte JPEG_QUALITY = 95;
  /** About the size the preview runs at, well inside the 1080p Camera2 guarantees beside a camera's largest photo: only its frames' results are read. */
  private static final Size PREVIEW = new Size(640, 480);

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

  private final HwioServer.Lens lens;
  /** The camera that opens, and the glass itself: the same, but for a lens inside a logical multi-camera. */
  private final CameraCharacteristics opened, own;
  private final int turns;
  private final long patienceMs;
  private final Handler handler;
  private final ImageReader preview;
  private CameraDevice camera;

  private Still(CameraManager manager, HwioServer.Lens lens, int rotation, long patienceMs, Handler handler) throws CameraAccessException {
    this.lens = lens;
    this.patienceMs = patienceMs;
    this.handler = handler;
    opened = manager.getCameraCharacteristics(lens.id);
    own = lens.physical == null ? opened : manager.getCameraCharacteristics(lens.physical);
    turns = HwioServer.turns(lens, own.get(CameraCharacteristics.SENSOR_ORIENTATION), rotation);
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

  static void run(String[] args, FileOutputStream out) {
    try {
      String name = args[1];
      if (!FORMATS.contains(args[2])) HwioServer.fail(HwioServer.EXIT_UNSUPPORTED, "a photo is " + String.join(" or ", FORMATS) + ", not " + args[2]);
      HandlerThread thread = new HandlerThread("photo");
      thread.start();
      Handler handler = new Handler(thread.getLooper());
      HwioServer.Orientation orientation = new HwioServer.Orientation(handler, args[3]);
      CameraManager manager = HwioServer.cameraManager();
      List<HwioServer.Lens> lenses = HwioServer.lenses(manager);
      if (lenses.isEmpty()) HwioServer.fail(1, "the camera service is restarting (it lists no cameras); take the photo again in a few seconds");
      Still still = new Still(manager, HwioServer.named(lenses, name), orientation.initial(), Long.parseLong(args[4]), handler);
      List<Shot> shots = shots(still.own, args[2]);
      if (shots.isEmpty())
        HwioServer.fail(HwioServer.EXIT_UNSUPPORTED, name + " has no " + args[2] + " output; it gives "
            + (args[2].equals("dng") && !shots(still.own, "jpg").isEmpty() ? "jpg" : "no photos"));
      still.open(manager);
      for (Shot shot : shots) {
        if (still.take(shot, out)) HwioServer.exit(0);
        System.err.println(name + " gave no " + args[2] + " at " + shot.size + (shot.format == ImageFormat.RAW10 ? " from its packed raw" : ""));
      }
      HwioServer.fail(1, name + " gave no " + args[2] + " at any size it lists"
          + (still.lens.physical == null ? "" : "; `" + still.lens.facing + "` is the camera it is part of"));
    } catch (Exception e) {
      HwioServer.fail(1, "photo failed: " + e);
    }
  }

  private static long area(Size size) {
    return (long) size.getWidth() * size.getHeight();
  }

  /** What {@code HwioServer list} tells of {@code own}'s photos: each format's largest size, and before it the maximum-resolution mode's largest where that is larger still. */
  static JSONArray photos(CameraCharacteristics own) throws JSONException {
    JSONArray photos = new JSONArray();
    for (String format : FORMATS) {
      boolean told = false;
      for (Shot shot : shots(own, format)) {
        if (!shot.maximum || !told) photos.put(new JSONObject().put("format", format).put("size", shot.size.toString()).put("maximumResolution", shot.maximum));
        if (!shot.maximum) break;
        told = true;
      }
    }
    return photos;
  }

  /** Every size {@code own}'s glass gives {@code format} at, largest first; of one size, the ordinary mode before the maximum-resolution one and 16-bit raw before packed. */
  private static List<Shot> shots(CameraCharacteristics own, String format) {
    List<Shot> shots = new ArrayList<>();
    for (int layout : format.equals("dng") ? new int[] {ImageFormat.RAW_SENSOR, ImageFormat.RAW10} : new int[] {ImageFormat.JPEG}) {
      add(shots, own.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP), layout, false);
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) add(shots, own.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP_MAXIMUM_RESOLUTION), layout, true);
    }
    shots.sort((x, y) -> area(x.size) != area(y.size) ? Long.compare(area(y.size), area(x.size)) : Boolean.compare(x.maximum, y.maximum));
    return shots;
  }

  private static void add(List<Shot> shots, StreamConfigurationMap map, int format, boolean maximum) {
    if (map == null) return;
    for (Size[] sizes : new Size[][] {map.getOutputSizes(format), map.getHighResolutionOutputSizes(format)})
      if (sizes != null) for (Size size : sizes) shots.add(new Shot(format, size, maximum));
  }

  private void open(CameraManager manager) throws Exception {
    String busy = lens.name + " is in use by another app; close that app, then take the photo again";
    CountDownLatch ready = new CountDownLatch(1);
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
          HwioServer.fail(1, busy);
        }

        @Override
        public void onError(CameraDevice device, int error) {
          HwioServer.fail(1, error == ERROR_CAMERA_IN_USE || error == ERROR_MAX_CAMERAS_IN_USE ? busy : lens.name + " camera error " + error);
        }
      }, handler);
    } catch (CameraAccessException e) {
      if (e.getReason() != CameraAccessException.CAMERA_IN_USE && e.getReason() != CameraAccessException.MAX_CAMERAS_IN_USE) throw e;
      HwioServer.fail(1, busy);
    }
    ready.await();
  }

  /** Takes the photo at {@code shot} and writes it; false when the camera won't at that size, nothing written. */
  private boolean take(Shot shot, FileOutputStream out) throws Exception {
    try (ImageReader reader = ImageReader.newInstance(shot.size.getWidth(), shot.size.getHeight(), shot.format, 1)) {
      CameraCaptureSession session = configure(reader.getSurface(), shot.maximum);
      if (session == null) return false;
      settle(session);
      CompletableFuture<Image> arrived = new CompletableFuture<>();
      reader.setOnImageAvailableListener(from -> arrived.complete(from.acquireNextImage()), handler);
      TotalCaptureResult result = capture(session, reader.getSurface(), shot, arrived).get();
      try (Image image = result == null ? null : arrived.get()) {
        return image != null && write(shot, image, result, out);
      }
    } catch (IllegalArgumentException refused) {
      // How Android turns down a session or a request this camera can't run.
      return false;
    }
  }

  /** A session of the preview and the photo; null when the camera won't run them together. */
  private CameraCaptureSession configure(Surface photo, boolean maximum) throws Exception {
    CompletableFuture<CameraCaptureSession> configured = new CompletableFuture<>();
    OutputConfiguration still = new OutputConfiguration(photo);
    if (maximum) still.addSensorPixelModeUsed(CameraMetadata.SENSOR_PIXEL_MODE_MAXIMUM_RESOLUTION);
    List<OutputConfiguration> outputs = List.of(new OutputConfiguration(preview.getSurface()), still);
    if (lens.physical != null) for (OutputConfiguration output : outputs) output.setPhysicalCameraId(lens.physical);
    camera.createCaptureSession(new SessionConfiguration(SessionConfiguration.SESSION_REGULAR, outputs, handler::post, new CameraCaptureSession.StateCallback() {
      @Override
      public void onConfigured(CameraCaptureSession session) {
        configured.complete(session);
      }

      @Override
      public void onConfigureFailed(CameraCaptureSession session) {
        configured.complete(null);
      }
    }));
    return configured.get();
  }

  /** A request for {@code target}; a lens inside a multi-camera at the camera's widest zoom, where it shows its whole sensor ({@code Device.rawZoom}). */
  private CaptureRequest.Builder request(int template, Surface target) throws CameraAccessException {
    CaptureRequest.Builder request = camera.createCaptureRequest(template);
    request.addTarget(target);
    Range<Float> zoom = opened.get(CameraCharacteristics.CONTROL_ZOOM_RATIO_RANGE);
    if (lens.physical != null && zoom != null) request.set(CaptureRequest.CONTROL_ZOOM_RATIO, zoom.getLower());
    if (focuses()) request.set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE);
    return request;
  }

  /** Whether this glass can be focused: a fixed-focus lens ({@code LENS_INFO_MINIMUM_FOCUS_DISTANCE} 0) has no focus to wait for, whatever modes it lists. */
  private boolean focuses() {
    Float nearest = own.get(CameraCharacteristics.LENS_INFO_MINIMUM_FOCUS_DISTANCE);
    if (nearest != null && nearest == 0) return false;
    for (int mode : own.get(CameraCharacteristics.CONTROL_AF_AVAILABLE_MODES)) if (mode == CameraMetadata.CONTROL_AF_MODE_CONTINUOUS_PICTURE) return true;
    return false;
  }

  /** Runs the preview until exposure and focus have settled. Under a flickering light or in the dark they may never: past {@link #patienceMs} a photo beats none. */
  private void settle(CameraCaptureSession session) throws Exception {
    CountDownLatch settled = new CountDownLatch(1);
    AtomicReference<String> waiting = new AtomicReference<>("a first frame");
    session.setRepeatingRequest(request(CameraDevice.TEMPLATE_PREVIEW, preview.getSurface()).build(), new CameraCaptureSession.CaptureCallback() {
      @Override
      public void onCaptureCompleted(CameraCaptureSession session, CaptureRequest request, TotalCaptureResult result) {
        String left = unsettled(result);
        if (left.isEmpty()) settled.countDown();
        else waiting.set(left);
      }
    }, handler);
    if (!settled.await(patienceMs, TimeUnit.MILLISECONDS))
      System.err.println(lens.name + " had not settled after " + patienceMs / 1000.0 + " s, waiting on " + waiting.get() + ": photo taken anyway");
  }

  /** What of the frame's exposure and focus is still on its way, each with its state; empty once neither is. A scan that ended without focus has settled too: the lens found nothing to focus on. */
  private String unsettled(TotalCaptureResult result) {
    List<String> left = new ArrayList<>();
    CaptureResult exposure = telling(result, CaptureResult.CONTROL_AE_STATE);
    if (!Controls.exposed(exposure))
      left.add("exposure (" + (exposure.get(CaptureResult.CONTROL_AE_STATE) == CaptureResult.CONTROL_AE_STATE_INACTIVE ? "inactive" : "searching") + ")");
    Integer focus = telling(result, CaptureResult.CONTROL_AF_STATE).get(CaptureResult.CONTROL_AF_STATE);
    if (focuses() && focus != null && (focus == CaptureResult.CONTROL_AF_STATE_INACTIVE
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
  private CompletableFuture<TotalCaptureResult> capture(CameraCaptureSession session, Surface photo, Shot shot, CompletableFuture<Image> arrived) throws CameraAccessException {
    CompletableFuture<TotalCaptureResult> taken = new CompletableFuture<>();
    CaptureRequest.Builder request = request(CameraDevice.TEMPLATE_STILL_CAPTURE, photo);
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
  private boolean write(Shot shot, Image image, TotalCaptureResult result, FileOutputStream out) throws IOException {
    Image.Plane plane = image.getPlanes()[0];
    if (shot.format == ImageFormat.JPEG) {
      ByteBuffer bytes = plane.getBuffer();
      while (bytes.hasRemaining()) out.getChannel().write(bytes);
      return true;
    }
    int[] upright = {ExifInterface.ORIENTATION_NORMAL, ExifInterface.ORIENTATION_ROTATE_90, ExifInterface.ORIENTATION_ROTATE_180, ExifInterface.ORIENTATION_ROTATE_270};
    // Not closed: that would close stdout, which the next size down still needs when this one is refused.
    BufferedOutputStream buffered = new BufferedOutputStream(out);
    try (DngCreator dng = new DngCreator(shot.maximum ? maximumResolution() : own, telling(result, CaptureResult.SENSOR_NEUTRAL_COLOR_POINT))) {
      dng.setOrientation(upright[turns]);
      if (shot.format == ImageFormat.RAW10) dng.writeInputStream(buffered, shot.size, new Unpacked(plane.getBuffer(), plane.getRowStride(), shot.size.getWidth(), shot.size.getHeight(), own.get(CameraCharacteristics.SENSOR_INFO_WHITE_LEVEL)), 0);
      else dng.writeImage(buffered, image);
    } catch (ReflectiveOperationException | IllegalArgumentException | IllegalStateException | AssertionError refused) {
      // DngCreator checks the size and the metadata before it writes a byte, and throws an IOException for what fails after.
      System.err.println(lens.name + "'s " + shot.size + " raw makes no dng: " + refused);
      return false;
    }
    buffered.flush();
    Size group = shot.maximum ? own.get(CameraCharacteristics.SENSOR_INFO_BINNING_FACTOR) : null;
    if (group != null && area(group) > 1)
      System.err.println(lens.name + "'s color filters cover " + group + " pixels each, and the camera doesn't say whether its " + shot.size + " raw is rearranged to the plain Bayer pattern the dng declares: if colors look wrong, that is why");
    return true;
  }

  /** {@code own} with the maximum-resolution mode's sensor sizes as its ordinary ones. {@code DngCreator} looks those up itself only for a camera with the {@code ULTRA_HIGH_RESOLUTION_SENSOR} capability, and refuses the size from one that lists the mode without it. Through Android's hidden setters: the SDK has none. */
  private CameraCharacteristics maximumResolution() throws ReflectiveOperationException {
    Object metadata = CameraCharacteristics.class.getMethod("getNativeCopy").invoke(own);
    Method set = metadata.getClass().getMethod("set", CameraCharacteristics.Key.class, Object.class);
    set.invoke(metadata, CameraCharacteristics.SENSOR_INFO_PIXEL_ARRAY_SIZE, own.get(CameraCharacteristics.SENSOR_INFO_PIXEL_ARRAY_SIZE_MAXIMUM_RESOLUTION));
    set.invoke(metadata, CameraCharacteristics.SENSOR_INFO_PRE_CORRECTION_ACTIVE_ARRAY_SIZE, own.get(CameraCharacteristics.SENSOR_INFO_PRE_CORRECTION_ACTIVE_ARRAY_SIZE_MAXIMUM_RESOLUTION));
    return CameraCharacteristics.class.getConstructor(metadata.getClass()).newInstance(metadata);
  }

  /**
   * A {@code RAW10} image as the little-endian 16-bit samples {@code DngCreator} reads, a row at a time: all of 8160x6144 would be 100 MB of heap.
   * - Four pixels lie in five bytes: the high 8 bits of each, then the low 2 bits of all four, the first pixel's lowest.
   * - A DNG carries the camera's one white level, so where that is past 10 bits the samples are shifted up to it.
   */
  private static final class Unpacked extends InputStream {
    private final ByteBuffer packed;
    private final int stride, rows, shift;
    private final byte[] from, samples;
    private int row, at;

    Unpacked(ByteBuffer packed, int stride, int width, int height, Integer white) {
      this.packed = packed;
      this.stride = stride;
      rows = height;
      shift = white == null ? 0 : Math.max(0, Integer.SIZE - Integer.numberOfLeadingZeros(white) - 10);
      from = new byte[width / 4 * 5];
      samples = new byte[width * 2];
      at = samples.length;
    }

    @Override
    public int read(byte[] into, int offset, int length) {
      if (at == samples.length) {
        if (row == rows) return -1;
        unpack();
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

    private void unpack() {
      packed.position(row++ * stride);
      packed.get(from);
      for (int pixel = 0; pixel < samples.length / 2; pixel++) {
        int group = pixel / 4 * 5, place = pixel % 4;
        int sample = ((from[group + place] & 0xff) << 2 | from[group + 4] >> place * 2 & 3) << shift;
        samples[pixel * 2] = (byte) sample;
        samples[pixel * 2 + 1] = (byte) (sample >> 8);
      }
      at = 0;
    }
  }
}

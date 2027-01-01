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
import java.nio.ByteBuffer;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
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

  /** One size the camera lists; {@code maximum}: only in its maximum-resolution pixel mode, each photosite read on its own (Android 12+). */
  private static final class Shot {
    final Size size;
    final boolean maximum;

    Shot(Size size, boolean maximum) {
      this.size = size;
      this.maximum = maximum;
    }
  }

  private final HwioServer.Lens lens;
  /** The camera that opens, and the glass itself: the same, but for a lens inside a logical multi-camera. */
  private final CameraCharacteristics opened, own;
  private final int format, turns;
  private final long patienceMs;
  private final Handler handler;
  private final ImageReader preview;
  private CameraDevice camera;

  private Still(CameraManager manager, HwioServer.Lens lens, int format, int rotation, long patienceMs, Handler handler) throws CameraAccessException {
    this.lens = lens;
    this.format = format;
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
      int format = imageFormat(args[2]);
      Still still = new Still(manager, HwioServer.named(lenses, name), format, orientation.initial(), Long.parseLong(args[4]), handler);
      List<Shot> shots = shots(still.own, format);
      if (shots.isEmpty())
        HwioServer.fail(HwioServer.EXIT_UNSUPPORTED, name + " has no " + args[2] + " output; it gives "
            + (format == ImageFormat.RAW_SENSOR && !shots(still.own, ImageFormat.JPEG).isEmpty() ? "jpg" : "no photos"));
      still.open(manager);
      for (Shot shot : shots) {
        if (still.take(shot, out)) HwioServer.exit(0);
        System.err.println(name + " gave no " + args[2] + " at " + shot.size);
      }
      HwioServer.fail(1, name + " gave no " + args[2] + " at any size it lists"
          + (still.lens.physical == null ? "" : "; `" + still.lens.facing + "` is the camera it is part of"));
    } catch (Exception e) {
      HwioServer.fail(1, "photo failed: " + e);
    }
  }

  private static int imageFormat(String format) {
    return format.equals("dng") ? ImageFormat.RAW_SENSOR : ImageFormat.JPEG;
  }

  private static long area(Size size) {
    return (long) size.getWidth() * size.getHeight();
  }

  /** What {@code HwioServer list} tells of {@code own}'s photos: each format's largest size, and the maximum-resolution mode's largest as an entry of its own, each format's in the order a photo tries them. */
  static JSONArray photos(CameraCharacteristics own) throws JSONException {
    JSONArray photos = new JSONArray();
    for (String format : FORMATS) {
      Set<Boolean> told = new HashSet<>();
      for (Shot shot : shots(own, imageFormat(format)))
        if (told.add(shot.maximum)) photos.put(new JSONObject().put("format", format).put("size", shot.size.toString()).put("maximumResolution", shot.maximum));
    }
    return photos;
  }

  /** Every size {@code own}'s glass gives {@code format} at, largest first. Raw leaves out the maximum-resolution sizes: in that mode the sensor's color filter may not be the plain Bayer pattern a DNG declares ({@code SENSOR_INFO_BINNING_FACTOR}). */
  private static List<Shot> shots(CameraCharacteristics own, int format) {
    List<Shot> shots = new ArrayList<>();
    add(shots, own.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP), format, false);
    if (format == ImageFormat.JPEG && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S)
      add(shots, own.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP_MAXIMUM_RESOLUTION), format, true);
    shots.sort((x, y) -> Long.compare(area(y.size), area(x.size)));
    return shots;
  }

  private static void add(List<Shot> shots, StreamConfigurationMap map, int format, boolean maximum) {
    if (map == null) return;
    for (Size[] sizes : new Size[][] {map.getOutputSizes(format), map.getHighResolutionOutputSizes(format)})
      if (sizes != null) for (Size size : sizes) shots.add(new Shot(size, maximum));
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
    try (ImageReader reader = ImageReader.newInstance(shot.size.getWidth(), shot.size.getHeight(), format, 1)) {
      CameraCaptureSession session = configure(reader.getSurface(), shot.maximum);
      if (session == null) return false;
      settle(session);
      CompletableFuture<Image> arrived = new CompletableFuture<>();
      reader.setOnImageAvailableListener(from -> arrived.complete(from.acquireNextImage()), handler);
      TotalCaptureResult result = capture(session, reader.getSurface(), shot.maximum, arrived).get();
      try (Image image = result == null ? null : arrived.get()) {
        if (image == null) return false;
        write(image, result, out);
        return true;
      }
    }
  }

  /** A session of the preview and the photo; null when the camera won't run them together. */
  private CameraCaptureSession configure(Surface photo, boolean maximum) throws Exception {
    CompletableFuture<CameraCaptureSession> configured = new CompletableFuture<>();
    OutputConfiguration still = new OutputConfiguration(photo);
    if (maximum) still.addSensorPixelModeUsed(CameraMetadata.SENSOR_PIXEL_MODE_MAXIMUM_RESOLUTION);
    List<OutputConfiguration> outputs = List.of(new OutputConfiguration(preview.getSurface()), still);
    if (lens.physical != null) for (OutputConfiguration output : outputs) output.setPhysicalCameraId(lens.physical);
    try {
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
    } catch (IllegalArgumentException refused) {
      return null;
    }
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
  private CompletableFuture<TotalCaptureResult> capture(CameraCaptureSession session, Surface photo, boolean maximum, CompletableFuture<Image> arrived) throws CameraAccessException {
    CompletableFuture<TotalCaptureResult> taken = new CompletableFuture<>();
    CaptureRequest.Builder request = request(CameraDevice.TEMPLATE_STILL_CAPTURE, photo);
    if (maximum) request.set(CaptureRequest.SENSOR_PIXEL_MODE, CameraMetadata.SENSOR_PIXEL_MODE_MAXIMUM_RESOLUTION);
    if (format == ImageFormat.JPEG) {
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

  private void write(Image image, TotalCaptureResult result, FileOutputStream out) throws IOException {
    if (format == ImageFormat.JPEG) {
      ByteBuffer bytes = image.getPlanes()[0].getBuffer();
      while (bytes.hasRemaining()) out.getChannel().write(bytes);
      return;
    }
    int[] upright = {ExifInterface.ORIENTATION_NORMAL, ExifInterface.ORIENTATION_ROTATE_90, ExifInterface.ORIENTATION_ROTATE_180, ExifInterface.ORIENTATION_ROTATE_270};
    try (DngCreator dng = new DngCreator(own, telling(result, CaptureResult.SENSOR_NEUTRAL_COLOR_POINT)); BufferedOutputStream buffered = new BufferedOutputStream(out)) {
      dng.setOrientation(upright[turns]).writeImage(buffered, image);
    }
  }
}

import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothClass;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothSocket;
import android.bluetooth.le.ScanCallback;
import android.bluetooth.le.ScanFilter;
import android.bluetooth.le.ScanResult;
import android.bluetooth.le.ScanSettings;
import android.content.Context;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.hardware.TriggerEvent;
import android.hardware.TriggerEventListener;
import android.location.Location;
import android.location.LocationManager;
import android.location.LocationRequest;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.Looper;
import android.os.SystemClock;
import android.system.ErrnoException;
import android.system.Os;
import java.io.BufferedReader;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.RandomAccessFile;
import java.nio.channels.FileLock;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.stream.Collectors;
import javax.crypto.Cipher;
import javax.crypto.spec.SecretKeySpec;

/**
 * {@code HwioServer sensors <id> <every ms> <once|loop> <rest ms|off> <lift|keep> [<kind>=<ms|off>…]}: every sensor the phone has, a line an event on stdout, {@code <type>\t<name>\t<1|0>\t<ns>\t<value>,…}.
 * - {@code type} is Android's ({@code android.sensor.light}), {@code name} the part's own, 1 marks the sensor Android gives by default for its type, {@code values} are {@code SensorEvent.values} as they come.
 * - {@code ns} is the event's own time on the boot clock, which {@link HwioServer#clock} lets hwio map onto its own.
 * - A sensor runs at its kind's rate ({@code light=5000}; {@code battery} for what is paired, {@code location} for where the phone is), else at the rest's; off, it isn't run.
 * - Every {@code every} ms, what came since the last pass is printed: a steady sensor's events each its own rate apart, any other's newest; at 0 every event is, as fast as the sensor gives them. {@code once} exits after the first pass.
 * - A paired Bluetooth device's battery is a line too, of type {@code bluetooth.battery}: {@link #batteries}.
 * - Where the phone is, is a line too, of type {@code android.location}: {@link #locate}. With {@code lift} it comes at its rate, not Android's for the background: {@link Throttle}.
 * - A looping run prints {@code told} (`SERVER.sensorsTold` in core.ts) once, after its first pass and its first asking of the paired batteries, whichever ends last: what it runs has had its chance to speak. At 0, which has no passes, that pass is the first {@link #rearmMs}.
 * - A one-shot sensor (significant motion) is armed again a pass after it fires.
 * - A sensor reports no slower than its own slowest rate, and as fast as any other app has it running; Android holds a pass's events and hands them over together.
 * - Measured on a Pixel 10 Pro XL's 40 sensors, across this process, Android's sensor service and its system server: 5% of one core at 1000 ms, 130% at 0; the accelerometer alone at 0, 45%; light and pressure alone at 1000 ms, or batteries alone, under 3%.
 */
final class Sensors implements SensorEventListener {
  static final String NAME = "sensors";
  /** How long earbuds may take to give their keys: AirPods Pro gave theirs inside it, after 30 packets of other news (measured). */
  private static final long KEYS_WAIT_MS = 5000;
  private final SensorManager manager;
  private final boolean each;
  private final Handler handler = new Handler(Looper.getMainLooper());
  private final long rearmMs;
  private final Map<Sensor, float[]> newest = new LinkedHashMap<>();
  private final Map<Sensor, Long> times = new java.util.concurrent.ConcurrentHashMap<>();
  /** Each sensor that reports at a steady rate: {@code {the least ns between two of its events kept, the ns its next is due}}. */
  private final Map<Sensor, long[]> steady = new HashMap<>();
  /** The steady sensors' events and the phone's fixes kept since the last pass, a line each. */
  private final StringBuilder kept = new StringBuilder();
  /** Each connected pair of Apple's earbuds' keys by its address, {@code {identity, battery}}, held for this run only and never written or said; none where it gave none. */
  private final Map<String, byte[][]> keys = new java.util.concurrent.ConcurrentHashMap<>();
  /** The earbuds last heard, by the address of the pair whose key knows them, "" for the strongest of the rest: {@code {<levels>\t<states>, <rssi>, <ns>}}. */
  private final Map<String, String[]> earbuds = new HashMap<>();
  /** What {@code told} still waits for: the first pass and the first {@link #batteries}, each on its own thread. */
  private final java.util.concurrent.atomic.AtomicInteger untold = new java.util.concurrent.atomic.AtomicInteger(2);

  private Sensors(SensorManager manager, boolean each, long rearmMs) {
    this.manager = manager;
    this.each = each;
    this.rearmMs = rearmMs;
  }

  /** Runs on the main looper, which the caller has prepared, until the process exits. */
  static void run(long everyMs, boolean once, String rest, boolean lift, Map<String, String> kinds) throws ReflectiveOperationException {
    Context context = (Context) Class.forName("com.genymobile.scrcpy.FakeContext").getMethod("get").invoke(null);
    SensorManager manager = (SensorManager) context.getSystemService(Context.SENSOR_SERVICE);
    // At 0 a one-shot sensor is armed again at Android's own normal rate (SENSOR_DELAY_NORMAL, 200 ms).
    Sensors sensors = new Sensors(manager, everyMs == 0 && !once, everyMs == 0 ? 200 : everyMs);
    Handler handler = sensors.handler;
    for (Sensor sensor : manager.getSensorList(Sensor.TYPE_ALL)) {
      // hwio's `slug` of the type's last part, as it names the sensor's readings.
      String type = sensor.getStringType();
      String rate = kinds.getOrDefault(type.substring(type.lastIndexOf('.') + 1).toLowerCase().replaceAll("[^a-z0-9]+", "-"), rest);
      if (rate.equals("off")) continue;
      if (sensor.getReportingMode() == Sensor.REPORTING_MODE_ONE_SHOT) sensors.arm(sensor);
      else sensors.ask(sensor, Long.parseLong(rate), everyMs);
    }
    String location = kinds.getOrDefault("location", rest);
    if (!location.equals("off")) {
      if (lift) new Throttle().lift();
      sensors.locate(context, Long.parseLong(location));
    }
    String battery = kinds.getOrDefault("battery", rest);
    BluetoothAdapter bluetooth = battery.equals("off") ? null : sensors.listen();
    // Asking Android of each paired device takes 60 ms (measured, 17 paired): on a thread of its own a fast pass isn't held up by it.
    long batteryMs = bluetooth == null || once ? 0 : Math.max(Long.parseLong(battery), sensors.rearmMs);
    HandlerThread thread = new HandlerThread("batteries");
    thread.start();
    Handler batteries = new Handler(thread.getLooper());
    batteries.post(() -> {
      sensors.batteries(bluetooth);
      sensors.told();
    });
    if (batteryMs > 0)
      batteries.postDelayed(new Runnable() {
        @Override
        public void run() {
          sensors.batteries(bluetooth);
          batteries.postDelayed(this, batteryMs);
        }
      }, batteryMs);
    if (!sensors.each)
      handler.postDelayed(new Runnable() {
        @Override
        public void run() {
          if (once) sensors.batteries(bluetooth);
          System.out.print(sensors.kept);
          sensors.newest.forEach((sensor, values) -> System.out.println(sensors.line(sensor, sensors.times.get(sensor), values)));
          System.out.flush();
          sensors.kept.setLength(0);
          sensors.newest.clear();
          if (once) HwioServer.exit(0);
          handler.postDelayed(this, everyMs);
        }
      }, everyMs);
    // Posted after the pass above and due no sooner, so it follows that pass's lines.
    handler.postDelayed(sensors::told, sensors.rearmMs);
    Looper.loop();
  }

  private void told() {
    if (untold.decrementAndGet() > 0) return;
    HwioServer.say("told");
  }

  /**
   * Starts hearing Apple's earbuds, which say their batteries in a broadcast to anyone near, never to the phone itself.
   * - Their "proximity pairing" message (Apple's id 0x004C, type 7, length 0x19) tells of the bud sending it first: byte 5's bit 0x20 says that one is the left.
   * - Byte 6 holds the buds' levels (first in the low half) and byte 7's low half the case's, in tenths, 15 where not known: a bud in a shut case, the case while shut.
   * - Byte 7's bits 0x10, 0x20 and 0x40 say the first bud, the other and the case is charging, byte 5's 0x02 and 0x08 that it is in an ear, the other way round where 0x40 says the sender is in the case.
   * - Checked on AirPods Pro (USB-C) with a bud in the case, both in, both in ears.
   * - A broadcast is its pair's whose identity key ({@link #keysOf}) makes the last three bytes of its address from the first three (Bluetooth's {@code ah}): with two pairs near, each was told apart (measured).
   * - That pair's battery key opens the broadcast's last 16 bytes: bytes 1 and 2 the first bud's level and the other's, byte 3 the case's, each a percent under a charging bit 0x80, 127 where not known. It read 95 and 91 where the open bytes said 90 and 90 (measured).
   * - A broadcast no key knows doesn't say whose it is: a pass keeps the strongest of those, for connected headphones that gave no key. {@code MATCH_MODE_STICKY} is no help, deaf to its owner's buds from across a room (measured at -57 dBm).
   * - {@code ActivityThread.main} does {@code initializeMainlineModules} for an app; without it this process has no Bluetooth.
   * @return the phone's Bluetooth, null where it has none
   */
  private BluetoothAdapter listen() {
    try {
      Class.forName("android.app.ActivityThread").getMethod("initializeMainlineModules").invoke(null);
      BluetoothAdapter bluetooth = BluetoothAdapter.getDefaultAdapter();
      bluetooth.getBluetoothLeScanner().startScan(
          List.of(new ScanFilter.Builder().setManufacturerData(0x004C, new byte[] {7, 0x19}).build()),
          new ScanSettings.Builder().build(),
          new ScanCallback() {
            @Override
            public void onScanResult(int callbackType, ScanResult result) {
              synchronized (Sensors.this) {
                byte[] said = result.getScanRecord().getManufacturerSpecificData(0x004C);
                String owner = owner(result.getDevice().getAddress());
                String[] last = earbuds.get(owner);
                if (said.length < 8 || (owner.isEmpty() && last != null && result.getRssi() < Integer.parseInt(last[1]))) return;
                boolean lowIsLeft = (said[5] & 0x20) != 0;
                String[] left = bud(said, lowIsLeft).split(",", 2), right = bud(said, !lowIsLeft).split(",", 2);
                byte[] exact = owner.isEmpty() || said.length < 24 ? null : aes(keys.get(owner)[1], Arrays.copyOfRange(said, said.length - 16, said.length), Cipher.DECRYPT_MODE);
                String levels = exact == null ? left[0] + "," + right[0] + "," + tenths(said[7] & 0xf) : percent(exact[lowIsLeft ? 1 : 2]) + "," + percent(exact[lowIsLeft ? 2 : 1]) + "," + percent(exact[3]);
                earbuds.put(owner, new String[] {"NaN," + levels + "\t" + left[1] + "," + right[1] + "," + ((said[7] & 0xf) > 10 ? "NaN" : String.valueOf(said[7] >> 6 & 1)), String.valueOf(result.getRssi()), String.valueOf(result.getTimestampNanos())});
              }
              if (each) batteries(bluetooth);
            }
          });
      return bluetooth;
    } catch (ReflectiveOperationException | RuntimeException e) {
      return null;
    }
  }

  /** One bud's {@code <level>,<charging>,<worn>} from a broadcast, {@code first} for the bud it tells of first (the low halves, bits 0x10 and 0x02), NaN throughout where its level isn't known. */
  private static String bud(byte[] said, boolean first) {
    String level = tenths(said[6] >> (first ? 0 : 4) & 0xf);
    return level.equals("NaN") ? "NaN,NaN,NaN" : level + "," + (said[7] >> (first ? 4 : 5) & 1) + "," + (said[5] >> (first == ((said[5] & 0x40) == 0) ? 1 : 3) & 1);
  }

  private static String tenths(int level) {
    return level > 10 ? "NaN" : String.valueOf(level * 10);
  }

  private static String percent(byte level) {
    return (level & 0x7f) > 100 ? "NaN" : String.valueOf(level & 0x7f);
  }

  private static byte[] aes(byte[] key, byte[] block, int mode) {
    try {
      Cipher cipher = Cipher.getInstance("AES/ECB/NoPadding");
      cipher.init(mode, new SecretKeySpec(key, "AES"));
      return cipher.doFinal(block);
    } catch (java.security.GeneralSecurityException e) {
      throw new IllegalStateException(e);
    }
  }

  /** The address of the connected pair whose identity key made the broadcast's {@code address}, "" where none did. */
  private String owner(String address) {
    byte[] said = new byte[6], block = new byte[16];
    for (int i = 0; i < 6; i++) said[i] = (byte) Integer.parseInt(address.substring(i * 3, i * 3 + 2), 16);
    System.arraycopy(said, 0, block, 13, 3);
    for (Map.Entry<String, byte[][]> pair : keys.entrySet()) {
      if (pair.getValue().length == 0) continue;
      byte[] made = aes(pair.getValue()[0], block, Cipher.ENCRYPT_MODE);
      if (made[13] == said[3] && made[14] == said[4] && made[15] == said[5]) return pair.getKey();
    }
    return "";
  }

  /**
   * Asks connected earbuds of Apple's for their keys, once a run, over their own channel (L2CAP 0x1001, open to the shell on Android 17, measured on AirPods Pro; hidden from apps): {@code {identity, battery}}, none where they give none.
   * - After a greeting, {@code 04 00 04 00 30 00 05 00} asks for both; the answer has 0x31 at byte 4, a count at byte 6, then each key as its kind (1 identity, 4 battery), a byte, its length, a byte, and itself.
   * - The identity key is kept turned end for end, as {@link #owner} uses it.
   */
  private static byte[][] keysOf(BluetoothDevice device) {
    byte[][] found = new byte[2][];
    try (BluetoothSocket socket = (BluetoothSocket) BluetoothDevice.class.getMethod("createInsecureL2capSocket", int.class).invoke(device, 0x1001)) {
      socket.connect();
      socket.getOutputStream().write(new byte[] {0, 0, 4, 0, 1, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0});
      socket.getOutputStream().write(new byte[] {4, 0, 4, 0, 0x30, 0, 5, 0});
      InputStream in = socket.getInputStream();
      byte[] packet = new byte[1024];
      // Other news comes first, 30 packets in a run measured; none at all ends the wait.
      for (long end = SystemClock.elapsedRealtime() + KEYS_WAIT_MS; found[0] == null && SystemClock.elapsedRealtime() < end; ) {
        if (in.available() == 0) {
          Thread.sleep(50);
          continue;
        }
        int length = in.read(packet);
        if (length < 7 || packet[4] != 0x31) continue;
        for (int at = 7, left = packet[6]; left > 0 && at + 4 <= length; left--) {
          byte[] key = Arrays.copyOfRange(packet, at + 4, at + 4 + packet[at + 2]);
          if (packet[at] == 1) for (int i = 0; i < key.length / 2; i++) { byte swap = key[i]; key[i] = key[key.length - 1 - i]; key[key.length - 1 - i] = swap; }
          if (packet[at] == 1 || packet[at] == 4) found[packet[at] == 1 ? 0 : 1] = key;
          at += 4 + packet[at + 2];
        }
      }
    } catch (ReflectiveOperationException | java.io.IOException | InterruptedException | RuntimeException e) {
      return new byte[0][];
    }
    return found[0] == null || found[1] == null ? new byte[0][] : found;
  }

  /**
   * The battery of each paired device, as a sensor's line of type {@code bluetooth.battery}: {@code <whole>,<left>,<right>,<case>}, NaN for what isn't known.
   * - Whole is what the device has told Android (hidden from apps, open to the shell; below 0 where it has said nothing).
   * - The pieces are the earbuds heard since the last pass: its own where the connected headphones gave their keys ({@link #keysOf}), else the strongest heard, taken to be the connected headphones Android has no level for.
   * - With them comes a line of type {@code bluetooth.battery.state}: {@code <left charging>,<left worn>,<right charging>,<right worn>,<case charging>}, 1 or 0.
   */
  private void batteries(BluetoothAdapter bluetooth) {
    if (bluetooth == null) return;
    try {
      for (BluetoothDevice device : bluetooth.getBondedDevices()) {
        int level = (int) BluetoothDevice.class.getMethod("getBatteryLevel").invoke(device);
        if (level >= 0) System.out.println("bluetooth.battery\t" + device.getName() + "\t0\t" + SystemClock.elapsedRealtimeNanos() + "\t" + level);
        if (level >= 0 || !(boolean) BluetoothDevice.class.getMethod("isConnected").invoke(device) || device.getBluetoothClass().getMajorDeviceClass() != BluetoothClass.Device.Major.AUDIO_VIDEO) continue;
        // Asked outside the lock a broadcast waits on: earbuds may take seconds to give them.
        byte[][] own = keys.computeIfAbsent(device.getAddress(), address -> keysOf(device));
        String[] heard;
        synchronized (this) {
          heard = earbuds.remove(own.length == 0 ? "" : device.getAddress());
        }
        if (heard == null) continue;
        String head = "\t" + device.getName() + "\t0\t" + heard[2] + "\t";
        System.out.println("bluetooth.battery" + head + heard[0].split("\t")[0]);
        System.out.println("bluetooth.battery.state" + head + heard[0].split("\t")[1]);
      }
      System.out.flush();
    } catch (ReflectiveOperationException | RuntimeException e) {
      System.err.println("bluetooth: " + e);
    }
  }

  /**
   * Asks Android for a fix of where the phone is every {@code rateMs}, 0 for as fast as its provider gives them: a line each, {@code <latitude>,<longitude>,<accuracy>,<altitude>,<altitude accuracy>,<heading>,<speed>}, NaN for what the fix lacks.
   * - Switched off on the phone, location gives no fix until it is switched on.
   * - Android's service refuses a package that isn't the caller's, and the manager would name the system's: it is given the shell's context, as scrcpy's {@code FakeContext} gives the clipboard's.
   * - Android counts this process as an app in the background and asks its provider for it only every 10 min (measured on a Pixel 10 Pro XL), unless {@link Throttle} lifts that. The least time between two fixes is set apart from it, so the ones another app asks for still come.
   * - Of the fused provider where Android can be asked for quality, else of GPS and the network both: before Android 12 it can't be, and the fused provider asked without one leaves GPS out.
   */
  private void locate(Context context, long rateMs) {
    try {
      LocationManager locations = (LocationManager) context.getSystemService(Context.LOCATION_SERVICE);
      boolean asksQuality = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S;
      List<String> providers = locations == null ? List.of() : locations.getAllProviders();
      List<String> asked = asksQuality && providers.contains(LocationManager.FUSED_PROVIDER) ? List.of(LocationManager.FUSED_PROVIDER) : List.of(LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER);
      java.lang.reflect.Field caller = LocationManager.class.getDeclaredField("mContext");
      caller.setAccessible(true);
      caller.set(locations, context);
      for (String provider : asked) {
        if (!providers.contains(provider)) continue;
        if (asksQuality)
          locations.requestLocationUpdates(provider, new LocationRequest.Builder(rateMs).setMinUpdateIntervalMillis(rateMs).setQuality(LocationRequest.QUALITY_HIGH_ACCURACY).build(), handler::post, this::located);
        else locations.requestLocationUpdates(provider, rateMs, 0, this::located, handler.getLooper());
      }
    } catch (ReflectiveOperationException | RuntimeException e) {
      System.err.println("location: " + e);
    }
  }

  private void located(Location fix) {
    kept.append("android.location\t").append(fix.getProvider()).append("\t1\t").append(fix.getElapsedRealtimeNanos())
        .append('\t').append(fix.getLatitude()).append(',').append(fix.getLongitude())
        .append(',').append(fix.hasAccuracy() ? fix.getAccuracy() : Float.NaN)
        .append(',').append(fix.hasAltitude() ? fix.getAltitude() : Double.NaN)
        .append(',').append(fix.hasVerticalAccuracy() ? fix.getVerticalAccuracyMeters() : Float.NaN)
        .append(',').append(fix.hasBearing() ? fix.getBearing() : Float.NaN)
        .append(',').append(fix.hasSpeed() ? fix.getSpeed() : Float.NaN).append('\n');
    if (!each) return;
    System.out.print(kept);
    System.out.flush();
    kept.setLength(0);
  }

  /**
   * The shell's place, for as long as a run asks for location by name with `--location-lift` on, in the phone's own setting of the apps Android gives fixes in the background at the rate they ask.
   * - Without it a 1 s ask became 10 min on a Pixel 10 Pro XL; with it that phone, still and indoors, gave a fix each 10 s (measured).
   * - {@link #RECORD} keeps what the setting was, from before it is changed until it is put back, so a run killed in between leaves the next one what to put back. A shell already in the setting is the user's own: nothing is recorded or changed.
   * - Runs share it through two locks on that file, which Linux drops however a run ends: {@link #TURN}, held by the one reading or changing either, and {@link #USE}, shared by all who need the shell there. The last to end puts the setting back.
   */
  static final class Throttle {
    private static final String SETTING = "location_background_throttle_package_whitelist";
    private static final String SHELL = "com.android.shell";
    private static final File RECORD = new File("/data/local/tmp/hwio-location-throttle");
    /** Before the setting's old value in the record, so that an empty record says there is none. */
    private static final String WAS = "was ";
    /** What {@code settings} prints for a setting that isn't set. */
    private static final String UNSET = "null";
    /** The byte of {@link #RECORD} each lock is on. */
    private static final long TURN = 0, USE = 1;
    private RandomAccessFile record;
    private FileLock turn, use;
    private boolean over;

    /** Puts the shell in the setting until this process ends. Not done once it is ending. */
    synchronized void lift() {
      if (over) return;
      HwioServer.ON_EXIT.add(this::restore);
      try {
        open();
        String now = settings("get", SETTING);
        boolean listed = Arrays.asList(now.split(",")).contains(SHELL);
        if (record.length() == 0) {
          if (listed) {
            RECORD.delete();
            return;
          }
          record.write((WAS + now).getBytes(StandardCharsets.UTF_8));
          record.getFD().sync();
        }
        use = record.getChannel().lock(USE, 1, true);
        if (!listed) settings("put", SETTING, now.equals(UNSET) || now.isEmpty() ? SHELL : now + "," + SHELL);
      } catch (IOException | RuntimeException e) {
        System.err.println("location: fixes may come only every 10 min, Android's rate for the background: " + e.getMessage());
      } finally {
        letGo();
      }
    }

    /** Takes the shell out of the setting again, unless another run needs it there: this run's doing, or that of one that was killed. */
    synchronized void restore() {
      over = true;
      if (use == null && !RECORD.exists()) return;
      try {
        if (use == null) open();
        else {
          turn = record.getChannel().lock(TURN, 1, false);
          use.release();
        }
        if (record.getChannel().tryLock(USE, 1, false) != null) {
          record.seek(0);
          String line = record.readLine();
          if (line != null) putBack(line.substring(WAS.length()));
          RECORD.delete();
        }
        use = null;
      } catch (IOException | RuntimeException e) {
        System.err.println("location: the phone's setting " + SETTING + " may still list " + SHELL + ", which the next run that starts this program takes out, as --every off,location=1 does: " + e.getMessage());
      } finally {
        letGo();
      }
    }

    /** Ends this run's turn, and its hold on the record where it has no use of it. */
    private void letGo() {
      try {
        if (use != null) turn.release();
        else if (record != null) record.close();
      } catch (IOException ignored) {
        // Dropped as the process ends.
      }
    }

    /** Takes out the shell alone, not what another put there meanwhile. */
    private static void putBack(String was) throws IOException {
      String now = settings("get", SETTING);
      if (!Arrays.asList(now.split(",")).contains(SHELL)) return;
      String left = Arrays.stream(now.split(",")).filter(name -> !name.equals(SHELL)).collect(Collectors.joining(","));
      if (left.isEmpty() && was.equals(UNSET)) settings("delete", SETTING);
      else settings("put", SETTING, left);
    }

    /** Opens the record once it is this run's turn; one its last user deleted while this waited is opened anew. */
    private void open() throws IOException {
      while (true) {
        record = new RandomAccessFile(RECORD, "rw");
        turn = record.getChannel().lock(TURN, 1, false);
        try {
          if (Os.fstat(record.getFD()).st_ino == Os.stat(RECORD.getPath()).st_ino) return;
        } catch (ErrnoException deleted) {
          // Opened anew below.
        }
        record.close();
      }
    }

    private static String settings(String verb, String... args) throws IOException {
      List<String> command = new java.util.ArrayList<>(List.of("cmd", "settings", verb, "global"));
      command.addAll(Arrays.asList(args));
      Process process = new ProcessBuilder(command).redirectErrorStream(true).start();
      try (BufferedReader out = new BufferedReader(new InputStreamReader(process.getInputStream(), StandardCharsets.UTF_8))) {
        String said = out.lines().collect(Collectors.joining("\n"));
        if (process.waitFor() != 0) throw new IOException(said);
        return said;
      } catch (InterruptedException e) {
        throw new IOException(e);
      }
    }
  }

  /** A one-shot sensor is armed again a pass after it fires: armed at once, a still Pixel 10 Pro XL's stationary detector fired 385 times a second and the phone spent a whole core on it (measured). */
  private void arm(Sensor sensor) {
    manager.requestTriggerSensor(new TriggerEventListener() {
      @Override
      public void onTrigger(TriggerEvent event) {
        heard(sensor, event.timestamp, event.values);
        handler.postDelayed(() -> arm(sensor), rearmMs);
      }
    }, sensor);
  }

  /**
   * Runs a sensor at {@code rateMs}. One that speaks only of a change is asked again that long later, a pass at least: asked, it says where it stands.
   * - A Pixel 10 Pro XL's color sensor said nothing more in 90 s of a screen going white, red, green, blue and black against it, and each color when asked again (measured).
   * - That phone's light sensor, which told of changes alone, missed a hand lifted off it while the color sensor beside it was asked each second (measured): each is asked, not only those that say nothing unasked.
   * - One that has never said anything has nothing to be asked for.
   * - Asking that phone's each second took a tenth of one core over the feed's 17% (measured); a kind run slower is asked less.
   */
  private void ask(Sensor sensor, long rateMs, long everyMs) {
    if (sensor.getReportingMode() == Sensor.REPORTING_MODE_ON_CHANGE) {
      handler.postDelayed(() -> {
        if (times.containsKey(sensor)) manager.unregisterListener(this, sensor);
        ask(sensor, rateMs, everyMs);
      }, Math.max(rateMs, rearmMs));
    }
    // Three quarters of its rate: asked at 20 ms, a Pixel 10 Pro XL's accelerometer came 19 to 21 ms apart (measured).
    if (sensor.getReportingMode() == Sensor.REPORTING_MODE_CONTINUOUS) steady.put(sensor, new long[] {rateMs * 750_000, Long.MIN_VALUE});
    manager.registerListener(this, sensor, (int) Math.min(rateMs * 1000, Integer.MAX_VALUE), (int) Math.min(everyMs * 1000, Integer.MAX_VALUE), handler);
  }

  private String line(Sensor sensor, long ns, float[] values) {
    StringBuilder line = new StringBuilder(sensor.getStringType()).append('\t').append(sensor.getName()).append('\t')
        .append(sensor.equals(manager.getDefaultSensor(sensor.getType(), sensor.isWakeUpSensor())) ? 1 : 0).append('\t').append(ns).append('\t');
    for (int i = 0; i < values.length; i++) line.append(i == 0 ? "" : ",").append(values[i]);
    return line.toString();
  }

  private void heard(Sensor sensor, long ns, float[] values) {
    times.put(sensor, ns);
    if (each) {
      HwioServer.say(line(sensor, ns, values));
      return;
    }
    // A steady sensor's events are kept by their own times, each its rate after the last: the newest of a pass alone lost 1 in 10 of an accelerometer's at 20 ms, the pass and the sensor drifting past each other (measured).
    long[] pace = steady.get(sensor);
    if (pace != null) {
      if (ns < pace[1]) return;
      pace[1] = ns + pace[0];
      kept.append(line(sensor, ns, values)).append('\n');
      return;
    }
    // Android hands every event of a sensor the same array: copied into the one kept for it.
    float[] last = newest.get(sensor);
    if (last == null || last.length != values.length) newest.put(sensor, values.clone());
    else System.arraycopy(values, 0, last, 0, values.length);
  }

  @Override
  public void onSensorChanged(SensorEvent event) {
    heard(event.sensor, event.timestamp, event.values);
  }

  @Override
  public void onAccuracyChanged(Sensor sensor, int accuracy) {}
}

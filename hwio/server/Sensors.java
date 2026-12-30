import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothClass;
import android.bluetooth.BluetoothDevice;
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
import android.os.Handler;
import android.os.HandlerThread;
import android.os.Looper;
import android.os.SystemClock;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * {@code HwioServer sensors <every ms> <once|loop> <rest ms|off> [<kind>=<ms|off>…]}: every sensor the phone has, a line an event on stdout, {@code <type>\t<name>\t<1|0>\t<ns>\t<value>,…}.
 * - {@code type} is Android's ({@code android.sensor.light}), {@code name} the part's own, 1 marks the sensor Android gives by default for its type, {@code values} are {@code SensorEvent.values} as they come.
 * - {@code ns} is the event's own time on the boot clock, which {@link HwioServer#clock} lets hwio map onto its own.
 * - A sensor runs at its kind's rate ({@code light=5000}; {@code battery} for what is paired), else at the rest's; off, it isn't run.
 * - Every {@code every} ms, each sensor's newest event since the last pass is printed; at 0 every event is, as fast as the sensor gives them. {@code once} exits after the first pass.
 * - A paired Bluetooth device's battery is a line too, of type {@code bluetooth.battery}: {@link #batteries}.
 * - A one-shot sensor (significant motion) is armed again a pass after it fires.
 * - A sensor reports no slower than its own slowest rate, and as fast as any other app has it running; Android holds a pass's events and hands them over together.
 * - Measured on a Pixel 10 Pro XL's 40 sensors, across this process, Android's sensor service and its system server: 5% of one core at 1000 ms, 130% at 0; the accelerometer alone at 0, 45%; light and pressure alone at 1000 ms, or batteries alone, under 3%.
 */
final class Sensors implements SensorEventListener {
  static final String NAME = "sensors";
  private final SensorManager manager;
  private final boolean each;
  private final Handler handler = new Handler(Looper.getMainLooper());
  private final long rearmMs;
  private final Map<Sensor, float[]> newest = new LinkedHashMap<>();
  private final Map<Sensor, Long> times = new java.util.HashMap<>();
  private String earbuds;
  private int earbudsRssi;
  private long earbudsNs;

  private Sensors(SensorManager manager, boolean each, long rearmMs) {
    this.manager = manager;
    this.each = each;
    this.rearmMs = rearmMs;
  }

  /** Runs on the main looper, which the caller has prepared, until the process exits. */
  static void run(long everyMs, boolean once, String rest, Map<String, String> kinds) throws ReflectiveOperationException {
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
      else manager.registerListener(sensors, sensor, (int) Math.min(Long.parseLong(rate) * 1000, Integer.MAX_VALUE), (int) Math.min(everyMs * 1000, Integer.MAX_VALUE), handler);
    }
    String battery = kinds.getOrDefault("battery", rest);
    BluetoothAdapter bluetooth = battery.equals("off") ? null : sensors.listen();
    sensors.batteries(bluetooth);
    // Asking Android of each paired device takes 60 ms (measured, 17 paired): on a thread of its own a fast pass isn't held up by it.
    long batteryMs = bluetooth == null || once ? 0 : Math.max(Long.parseLong(battery), sensors.rearmMs);
    HandlerThread thread = new HandlerThread("batteries");
    thread.start();
    Handler batteries = new Handler(thread.getLooper());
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
          sensors.newest.forEach((sensor, values) -> System.out.println(sensors.line(sensor, sensors.times.get(sensor), values)));
          System.out.flush();
          sensors.newest.clear();
          if (once) HwioServer.exit(0);
          handler.postDelayed(this, everyMs);
        }
      }, everyMs);
    Looper.loop();
  }

  /**
   * Starts hearing Apple's earbuds, which say their batteries in a broadcast to anyone near, never to the phone itself.
   * - Their "proximity pairing" message (Apple's id 0x004C, type 7, length 0x19) tells of the bud sending it first: byte 5's bit 0x20 says that one is the left.
   * - Byte 6 holds the buds' levels (first in the low half) and byte 7's low half the case's, in tenths, 15 where not known: a bud in a shut case, the case while shut.
   * - Byte 7's bits 0x10, 0x20 and 0x40 say the first bud, the other and the case is charging, byte 5's 0x02 and 0x08 that it is in an ear, the other way round where 0x40 says the sender is in the case.
   * - Checked on AirPods Pro (USB-C) with a bud in the case, both in, both in ears.
   * - A broadcast doesn't say whose it is: a pass keeps the strongest. {@code MATCH_MODE_STICKY} is no help, deaf to its owner's buds from across a room (measured at -57 dBm).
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
                if (said.length < 8 || (earbuds != null && result.getRssi() < earbudsRssi)) return;
                boolean lowIsLeft = (said[5] & 0x20) != 0;
                String left = bud(said, lowIsLeft), right = bud(said, !lowIsLeft);
                earbuds = "NaN," + left.split(",")[0] + "," + right.split(",")[0] + "," + tenths(said[7] & 0xf) + "\t" + left.substring(left.indexOf(',') + 1) + "," + right.substring(right.indexOf(',') + 1) + "," + ((said[7] & 0xf) > 10 ? "NaN" : String.valueOf(said[7] >> 6 & 1));
                earbudsRssi = result.getRssi();
                earbudsNs = result.getTimestampNanos();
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

  /**
   * The battery of each paired device, as a sensor's line of type {@code bluetooth.battery}: {@code <whole>,<left>,<right>,<case>}, NaN for what isn't known.
   * - Whole is what the device has told Android (hidden from apps, open to the shell; below 0 where it has said nothing).
   * - The pieces are the earbuds heard since the last pass, taken to be the connected headphones Android has no level for.
   * - With them comes a line of type {@code bluetooth.battery.state}: {@code <left charging>,<left worn>,<right charging>,<right worn>,<case charging>}, 1 or 0.
   */
  private synchronized void batteries(BluetoothAdapter bluetooth) {
    if (bluetooth == null) return;
    try {
      for (BluetoothDevice device : bluetooth.getBondedDevices()) {
        int level = (int) BluetoothDevice.class.getMethod("getBatteryLevel").invoke(device);
        boolean heard = level < 0 && earbuds != null && (boolean) BluetoothDevice.class.getMethod("isConnected").invoke(device)
            && device.getBluetoothClass().getMajorDeviceClass() == BluetoothClass.Device.Major.AUDIO_VIDEO;
        if (level < 0 && !heard) continue;
        String head = "\t" + device.getName() + "\t0\t" + (heard ? earbudsNs : SystemClock.elapsedRealtimeNanos()) + "\t";
        System.out.println("bluetooth.battery" + head + (heard ? earbuds.split("\t")[0] : level));
        if (heard) System.out.println("bluetooth.battery.state" + head + earbuds.split("\t")[1]);
        if (heard) earbuds = null;
      }
      System.out.flush();
    } catch (ReflectiveOperationException | RuntimeException e) {
      System.err.println("bluetooth: " + e);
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

  private String line(Sensor sensor, long ns, float[] values) {
    StringBuilder line = new StringBuilder(sensor.getStringType()).append('\t').append(sensor.getName()).append('\t')
        .append(sensor.equals(manager.getDefaultSensor(sensor.getType(), sensor.isWakeUpSensor())) ? 1 : 0).append('\t').append(ns).append('\t');
    for (int i = 0; i < values.length; i++) line.append(i == 0 ? "" : ",").append(values[i]);
    return line.toString();
  }

  private void heard(Sensor sensor, long ns, float[] values) {
    if (each) {
      System.out.println(line(sensor, ns, values));
      System.out.flush();
      return;
    }
    // Android hands every event of a sensor the same array: copied into the one kept for it.
    float[] kept = newest.get(sensor);
    if (kept == null || kept.length != values.length) newest.put(sensor, values.clone());
    else System.arraycopy(values, 0, kept, 0, values.length);
    times.put(sensor, ns);
  }

  @Override
  public void onSensorChanged(SensorEvent event) {
    heard(event.sensor, event.timestamp, event.values);
  }

  @Override
  public void onAccuracyChanged(Sensor sensor, int accuracy) {}
}

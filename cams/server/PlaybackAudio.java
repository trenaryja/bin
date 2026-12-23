import android.media.MediaRecorder;
import android.os.Build;

/**
 * Everything the phone plays, as stream {@code screen-audio}: recorded as the shell user the way scrcpy 5.1 does by default ({@code AudioDirectCapture}, its {@code output} source), from the REMOTE_SUBMIX source.
 * - The phone's own speaker goes quiet meanwhile: the submix takes the output instead of playing it (scrcpy's docs: "disables playback on the device").
 * - Android 11 lets a shell process record only while one of the shell's activities is in front, which scrcpy opens and cams doesn't; it refuses there and on anything older.
 */
final class PlaybackAudio {
  static final String NAME = "screen-audio";
  /** Android 12: the first that lets a shell process record with no activity of its own in front. */
  private static final int FIRST_SDK = 31;

  private PlaybackAudio() {}

  static void start(String scid) throws Exception {
    if (Build.VERSION.SDK_INT < FIRST_SDK)
      CamsServer.fail(CamsServer.EXIT_UNSUPPORTED, NAME + " needs Android 12 or later and this phone runs " + Build.VERSION.RELEASE
          + ": cams can't record what an older Android plays; its mic still streams");
    new CamsServer.Audio(scid, NAME, MediaRecorder.AudioSource.REMOTE_SUBMIX).start();
  }
}

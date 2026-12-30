//! Reads one Core Audio input device as raw sound on stdout: 32-bit float samples, its channels interleaved, at the device's own rate.
//! `hwio-hear <device> <start>`, the device by its uid, or as the property list of an aggregate device to make for as long as this runs: the first sample written is the one heard `start` seconds into the host clock, and each after it stays on that clock: silence stands in where the device gave none, and a sample is dropped or added as its own clock runs off (a built-in mic's by 8 parts in a million, measured: 0.7 s a day).
//! ffmpeg's own reader fixes the layout of a device's sound from its first buffer, and under load macOS changes it at the second: 18 of 30 stereo starts came out at double pitch (measured, ffmpeg 9.1, macOS 27).

#[cfg(target_os = "macos")]
mod mac {
    use std::ffi::c_void;
    use std::io::Write;
    use std::sync::mpsc::{channel, Sender};

    #[repr(C)]
    struct Address(u32, u32, u32);
    #[repr(C)]
    struct Buffer {
        channels: u32,
        bytes: u32,
        data: *const f32,
    }
    #[repr(C)]
    struct BufferList {
        count: u32,
        buffers: [Buffer; 1],
    }
    #[repr(C)]
    struct TimeStamp {
        sample: f64,
        host: u64,
    }
    type IoProc = extern "C" fn(
        u32,
        *const TimeStamp,
        *const BufferList,
        *const TimeStamp,
        *mut c_void,
        *const TimeStamp,
        *mut c_void,
    ) -> i32;

    #[link(name = "CoreAudio", kind = "framework")]
    extern "C" {
        fn AudioObjectGetPropertyData(
            object: u32,
            address: *const Address,
            qualifier_size: u32,
            qualifier: *const c_void,
            size: *mut u32,
            data: *mut c_void,
        ) -> i32;
        fn AudioDeviceCreateIOProcID(
            device: u32,
            proc: IoProc,
            client: *mut c_void,
            id: *mut *mut c_void,
        ) -> i32;
        fn AudioDeviceStart(device: u32, id: *mut c_void) -> i32;
        fn AudioHardwareCreateAggregateDevice(about: *const c_void, device: *mut u32) -> i32;
    }
    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFStringCreateWithBytes(
            allocator: *const c_void,
            bytes: *const u8,
            length: isize,
            encoding: u32,
            external: u8,
        ) -> *const c_void;
    }
    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFDataCreate(allocator: *const c_void, bytes: *const u8, length: isize)
            -> *const c_void;
        fn CFPropertyListCreateWithData(
            allocator: *const c_void,
            data: *const c_void,
            options: usize,
            format: *mut isize,
            error: *mut *const c_void,
        ) -> *const c_void;
    }
    extern "C" {
        fn mach_timebase_info(info: *mut [u32; 2]) -> i32;
    }

    const fn four(letters: &[u8; 4]) -> u32 {
        u32::from_be_bytes(*letters)
    }
    const GLOBAL: u32 = four(b"glob");
    /// `kCFStringEncodingUTF8`.
    const UTF8: u32 = 0x0800_0100;

    struct Heard {
        to: Sender<Vec<f32>>,
        rate: f64,
        /// Seconds a tick of the host clock lasts.
        tick: f64,
        start: f64,
        /// Frames written.
        written: f64,
    }

    /// Hands the writer each buffer's samples, channels interleaved, from `start` on, where the host clock has them.
    extern "C" fn heard(
        _: u32,
        _: *const TimeStamp,
        input: *const BufferList,
        at: *const TimeStamp,
        _: *mut c_void,
        _: *const TimeStamp,
        client: *mut c_void,
    ) -> i32 {
        let state = unsafe { &mut *(client as *mut Heard) };
        let buffers = unsafe {
            std::slice::from_raw_parts((*input).buffers.as_ptr(), (*input).count as usize)
        };
        let Some(first) = buffers.first().filter(|buffer| buffer.channels > 0) else {
            return 0;
        };
        let frames = first.bytes as usize / 4 / first.channels as usize;
        let channels: usize = buffers.iter().map(|buffer| buffer.channels as usize).sum();
        let due = (unsafe { (*at).host } as f64 * state.tick - state.start) * state.rate;
        let missing = (due - state.written).trunc();
        let skip = (-missing).clamp(0.0, frames as f64) as usize;
        if skip == frames {
            return 0;
        }
        let silent = missing.max(0.0) as usize;
        state.written += (silent + frames - skip) as f64;
        let mut samples = vec![0.0; silent * channels];
        samples.reserve(frames * channels);
        for frame in skip..frames {
            for buffer in buffers {
                let width = buffer.channels as usize;
                samples.extend_from_slice(unsafe {
                    std::slice::from_raw_parts(buffer.data.add(frame * width), width)
                });
            }
        }
        let _ = state.to.send(samples);
        0
    }

    fn property<T>(
        object: u32,
        selector: &[u8; 4],
        scope: u32,
        qualifier: Option<&*const c_void>,
        into: &mut T,
    ) -> bool {
        let mut size = std::mem::size_of::<T>() as u32;
        let (qualifier_size, qualifier) = qualifier.map_or((0, std::ptr::null()), |it| {
            (8, it as *const _ as *const c_void)
        });
        unsafe {
            AudioObjectGetPropertyData(
                object,
                &Address(four(selector), scope, 0),
                qualifier_size,
                qualifier,
                &mut size,
                into as *mut T as *mut c_void,
            ) == 0
        }
    }

    pub fn run(uid: &str, start: f64) -> Result<(), String> {
        let (none, text, length) = (std::ptr::null(), uid.as_ptr(), uid.len() as isize);
        let (mut device, mut rate, mut timebase) = (0u32, 0f64, [0u32; 2]);
        if uid.starts_with('<') {
            unsafe {
                let about = CFPropertyListCreateWithData(
                    none,
                    CFDataCreate(none, text, length),
                    0,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                );
                AudioHardwareCreateAggregateDevice(about, &mut device);
            }
        } else {
            let name = unsafe { CFStringCreateWithBytes(none, text, length, UTF8, 0) };
            property(1, b"uidd", GLOBAL, Some(&name), &mut device);
        }
        if device == 0 {
            return Err(format!("this Mac has no sound device {uid}"));
        }
        property(device, b"nsrt", GLOBAL, None, &mut rate);
        unsafe { mach_timebase_info(&mut timebase) };
        let (to, from) = channel::<Vec<f32>>();
        let state = Box::into_raw(Box::new(Heard {
            to,
            rate,
            tick: timebase[0] as f64 / timebase[1] as f64 / 1e9,
            start,
            written: 0.0,
        }));
        let mut id = std::ptr::null_mut();
        let code =
            unsafe { AudioDeviceCreateIOProcID(device, heard, state as *mut c_void, &mut id) };
        let code = if code == 0 {
            unsafe { AudioDeviceStart(device, id) }
        } else {
            code
        };
        if code != 0 {
            return Err(format!("macOS won't start {uid} (Core Audio error {code})"));
        }
        let mut out = std::io::stdout().lock();
        for samples in from {
            let bytes = unsafe {
                std::slice::from_raw_parts(samples.as_ptr() as *const u8, samples.len() * 4)
            };
            if out.write_all(bytes).is_err() {
                break;
            }
        }
        Ok(())
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    #[cfg(target_os = "macos")]
    let result = match (
        args.get(1),
        args.get(2).and_then(|start| start.parse().ok()),
    ) {
        (Some(uid), Some(start)) => mac::run(uid, start),
        _ => Err("usage: hwio-hear <device uid, or an aggregate device's property list> <start, seconds on the host clock>".into()),
    };
    #[cfg(not(target_os = "macos"))]
    let result: Result<(), String> = Err(format!("{} reads sound on macOS alone", args[0]));
    if let Err(why) = result {
        eprintln!("{why}");
        std::process::exit(1);
    }
}

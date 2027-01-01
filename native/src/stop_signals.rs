//! The signals that stop a worker.

use std::io;
use std::mem::MaybeUninit;
use std::ptr;
use std::sync::Mutex;

use tokio::signal::unix::{signal, Signal, SignalKind};

/// The handler Tokio installed for each signal, in the order of `SIGNALS`.
static HANDLERS: Mutex<[Option<libc::sigaction>; 2]> = Mutex::new([None; 2]);
const SIGNALS: [libc::c_int; 2] = [libc::SIGTERM, libc::SIGINT];

/// Hears the signals from the moment it's made.
pub(crate) struct StopSignals {
    terminate: Signal,
    interrupt: Signal,
}

impl StopSignals {
    /// Listen, and make sure Tokio's handlers are in place for sdk-core too.
    /// Call it before each worker run, with the JavaScript listener already
    /// there.
    ///
    /// Tokio installs a handler once per process. Node puts the default one
    /// back when the last JavaScript listener for a signal goes away, as at the
    /// end of a run, and Tokio doesn't notice: without this, a second run in
    /// the process would never be told to stop. Tokio's handler passes each
    /// signal on to the one it found, which is Node's, so JavaScript listeners
    /// keep working.
    pub(crate) fn listen() -> io::Result<Self> {
        let signals = Self {
            terminate: signal(SignalKind::terminate())?,
            interrupt: signal(SignalKind::interrupt())?,
        };
        let mut handlers = HANDLERS.lock().unwrap_or_else(|error| error.into_inner());
        for (number, handler) in SIGNALS.into_iter().zip(handlers.iter_mut()) {
            match handler {
                None => *handler = Some(change_handler(number, None)?),
                Some(ours) => {
                    change_handler(number, Some(ours))?;
                }
            }
        }
        Ok(signals)
    }

    pub(crate) async fn recv(&mut self) {
        tokio::select! {
            _ = self.terminate.recv() => {}
            _ = self.interrupt.recv() => {}
        }
    }
}

/// Install `new`, if given, and return the handler that was there before.
fn change_handler(
    number: libc::c_int,
    new: Option<&libc::sigaction>,
) -> io::Result<libc::sigaction> {
    let mut before = MaybeUninit::uninit();
    // SAFETY: `new` is null or a handler this same call returned earlier, and
    // `before` has room for the one the kernel writes back.
    let result = unsafe {
        libc::sigaction(
            number,
            new.map_or(ptr::null(), ptr::from_ref),
            before.as_mut_ptr(),
        )
    };
    if result != 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: sigaction succeeded, so it filled `before` in.
    Ok(unsafe { before.assume_init() })
}

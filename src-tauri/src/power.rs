//! Whether the computer is running on its battery, which automatic OCR waits out (ADR 0007).
//! Read from the system when asked and nowhere kept, shown or written down. A computer with no
//! battery, or whose answer can't be told, counts as plugged in; so does one running on a UPS,
//! and a mouse's battery is not the computer's.

/// Where the power state comes from, so tests can stand in for the machine.
pub trait PowerSource {
    fn on_battery(&self) -> bool;
}

/// This computer's own answer.
pub struct SystemPower;

impl PowerSource for SystemPower {
    #[cfg(target_os = "linux")]
    fn on_battery(&self) -> bool {
        linux::on_battery(std::path::Path::new("/sys/class/power_supply"))
    }

    #[cfg(target_os = "macos")]
    fn on_battery(&self) -> bool {
        macos::on_battery()
    }

    #[cfg(windows)]
    fn on_battery(&self) -> bool {
        windows::on_battery()
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    fn on_battery(&self) -> bool {
        false
    }
}

#[cfg(target_os = "linux")]
mod linux {
    use std::path::Path;

    /// The kernel's supplies under `root`: a battery of the computer's own that is draining,
    /// with no mains supply connected.
    pub fn on_battery(root: &Path) -> bool {
        let Ok(supplies) = std::fs::read_dir(root) else {
            return false;
        };
        let mut draining = false;
        for supply in supplies.flatten() {
            let read = |name: &str| {
                std::fs::read_to_string(supply.path().join(name))
                    .map(|text| text.trim().to_owned())
                    .unwrap_or_default()
            };
            match read("type").as_str() {
                "Mains" if read("online") == "1" => return false,
                // A "Device" supply powers a peripheral, such as a wireless mouse.
                "Battery" if read("scope") != "Device" => {
                    draining |= read("status") == "Discharging";
                }
                _ => {}
            }
        }
        draining
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use std::ffi::{c_char, c_void, CStr};

    #[link(name = "IOKit", kind = "framework")]
    extern "C" {
        fn IOPSCopyPowerSourcesInfo() -> *const c_void;
        fn IOPSGetProvidingPowerSourceType(snapshot: *const c_void) -> *const c_void;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFStringGetCString(
            string: *const c_void,
            buffer: *mut c_char,
            size: isize,
            encoding: u32,
        ) -> u8;
        fn CFRelease(object: *const c_void);
    }

    const UTF8: u32 = 0x0800_0100;

    /// IOKit names what is powering the Mac: "AC Power", "Battery Power" or "UPS Power".
    pub fn on_battery() -> bool {
        let mut name = [0 as c_char; 32];
        // SAFETY: the snapshot is ours to release; the type it names is not, and is read
        // before that into a buffer of the size given.
        let read = unsafe {
            let snapshot = IOPSCopyPowerSourcesInfo();
            if snapshot.is_null() {
                return false;
            }
            let kind = IOPSGetProvidingPowerSourceType(snapshot);
            let read = !kind.is_null()
                && CFStringGetCString(kind, name.as_mut_ptr(), name.len() as isize, UTF8) != 0;
            CFRelease(snapshot);
            read
        };
        // SAFETY: a successful copy leaves a NUL-terminated string in the buffer.
        read && unsafe { CStr::from_ptr(name.as_ptr()) }.to_bytes() == b"Battery Power"
    }
}

#[cfg(windows)]
mod windows {
    use windows_sys::Win32::System::Power::{
        GetPwrCapabilities, GetSystemPowerStatus, SYSTEM_POWER_CAPABILITIES, SYSTEM_POWER_STATUS,
    };

    pub fn on_battery() -> bool {
        // SAFETY: each call fills the zeroed plain struct it is given.
        unsafe {
            let mut status: SYSTEM_POWER_STATUS = std::mem::zeroed();
            if GetSystemPowerStatus(&mut status) == 0 {
                return false;
            }
            let mut capabilities: SYSTEM_POWER_CAPABILITIES = std::mem::zeroed();
            // Windows lists a UPS as a battery too, and marks it as a short-term one.
            let ups = GetPwrCapabilities(&mut capabilities) && capabilities.BatteriesAreShortTerm;
            super::windows_on_battery(status.ACLineStatus, status.BatteryFlag, ups)
        }
    }
}

/// `GetSystemPowerStatus`'s answer: line status 0 is off line (255 unknown); flag 128 means
/// there is no system battery (255 unknown).
#[cfg(any(windows, test))]
fn windows_on_battery(ac_line: u8, battery_flag: u8, ups: bool) -> bool {
    ac_line == 0 && battery_flag != 255 && battery_flag & 128 == 0 && !ups
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_counts_only_a_known_system_battery_off_line() {
        assert!(windows_on_battery(0, 1, false));
        assert!(windows_on_battery(0, 0, false), "charged between levels");
        for (ac, flag, ups, what) in [
            (1, 1, false, "plugged in"),
            (255, 1, false, "line unknown"),
            (0, 128, false, "no system battery"),
            (0, 255, false, "battery unknown"),
            (0, 1, true, "a UPS"),
        ] {
            assert!(!windows_on_battery(ac, flag, ups), "{what}");
        }
    }

    /// One supply as the kernel lays it out: its attributes, each in a file.
    #[cfg(target_os = "linux")]
    type Supply<'a> = &'a [(&'a str, &'a str)];

    #[cfg(target_os = "linux")]
    fn linux_on_battery(supplies: &[Supply<'_>]) -> bool {
        let root = tempfile::tempdir().unwrap();
        for (number, attributes) in supplies.iter().enumerate() {
            let folder = root.path().join(format!("supply{number}"));
            std::fs::create_dir(&folder).unwrap();
            for (name, value) in *attributes {
                std::fs::write(folder.join(name), format!("{value}\n")).unwrap();
            }
        }
        linux::on_battery(root.path())
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_counts_only_the_computers_own_draining_battery() {
        let unplugged: Supply = &[("type", "Mains"), ("online", "0")];
        let plugged: Supply = &[("type", "Mains"), ("online", "1")];
        let draining: Supply = &[("type", "Battery"), ("status", "Discharging")];
        let holding: Supply = &[("type", "Battery"), ("status", "Not charging")];
        let mouse: Supply = &[
            ("type", "Battery"),
            ("scope", "Device"),
            ("status", "Discharging"),
        ];
        let ups: Supply = &[("type", "UPS"), ("status", "Discharging")];

        assert!(linux_on_battery(&[unplugged, draining]));
        assert!(linux_on_battery(&[draining]), "no mains supply listed");
        assert!(!linux_on_battery(&[plugged, draining]));
        assert!(!linux_on_battery(&[unplugged, holding]));
        assert!(!linux_on_battery(&[]), "no battery");
        assert!(!linux_on_battery(&[unplugged, mouse]));
        assert!(!linux_on_battery(&[ups]));
        assert!(!linux_on_battery(&[&[("type", "Battery")]]), "unknown");
        assert!(!linux::on_battery(std::path::Path::new("/no/such/folder")));
    }
}

# macOS LaunchAgent capture

`gui-geoanalyticsd.txt` comes from `/bin/launchctl print "gui/$(id -u)/com.apple.geoanalyticsd"`
on macOS 27.3.1 (26C91), 2026-12-26.
The capture retains the job header, plist path, type, state, executable, arguments, run interval, and properties.
The UID was replaced with `000`, and the other fields were omitted.
The retained fields contained no disabled marker.

The test substitutes the watchdog's label, paths and arguments to exercise Remi's identity checks
against this output format; its interval test uses the captured interval.
A separate read-only `launchctl print` for the absent Remi watchdog on this Mac exited 113.

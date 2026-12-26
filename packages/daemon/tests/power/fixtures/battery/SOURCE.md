# Level 1 battery fixtures

- Mac mini, macOS 27.3.1, 2026-12-26. Captured with `pmset -g batt` and `ioreg -r -c AppleSmartBattery -d 1`.
- MacBook Air on AC at 100%, from OG-CAP's `ac-idle` capture. The same two read-only commands supplied the source.

The ioreg fixtures retain the node header and the `BatteryInstalled` property block delimiters.
Other properties are omitted and numeric IDs are redacted.
The on-battery and charging rows in the parser test are synthetic pending the corresponding OG-CAP captures.

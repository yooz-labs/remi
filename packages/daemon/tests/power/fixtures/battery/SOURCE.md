# Level 1 battery fixtures

- Mac mini, macOS 27.3.1, 2026-12-26. Captured with `pmset -g batt` and `ioreg -r -c AppleSmartBattery -d 1`.
- MacBook Air (Mac16,12), macOS 27.3.1 (26C91), 2026-12-26. The same two read-only commands supplied the OG-CAP captures:
  - `ac-idle`: AC at 100%, charged.
  - `battery-just-unplugged`: battery at 100%, discharging with no estimate.
  - `battery-idle`: battery at 97%, discharging with 9:38 remaining.
  - `charging`: AC at 88%, charging with 0:51 remaining.

The ioreg fixtures retain the node header and the `BatteryInstalled` property block delimiters.
Other properties are omitted, and the numeric IDs in both command outputs are redacted.

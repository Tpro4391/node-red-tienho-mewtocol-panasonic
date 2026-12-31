# @tpro4391/node-red-tienho-mewtocol-panasonic

[![npm](https://img.shields.io/npm/v/@tpro4391/node-red-tienho-mewtocol-panasonic)](https://www.npmjs.com/package/@tpro4391/node-red-tienho-mewtocol-panasonic)

Panasonic PLC **MEWTOCOL-COM over TCP** for Node-RED (FP-X / FP-XH / FP0H / FP7 / FP-Sigma with ET-LAN,
or any serial-to-Ethernet converter in front of a MEWTOCOL port).

Reference: [Panasonic MEWTOCOL manual](https://mediap.industry.panasonic.eu/assets/custom-upload/Factory%20&%20Automation/PLC/Manuals/mn_all_plcs_mewtocol_user_pidsx_en.pdf)

## What's new in 1.0

- **One shared, persistent TCP connection per PLC** with a FIFO command queue (0.0.x opened a new socket for every message).
- Auto reconnect with back-off, fail-fast while the PLC is offline, bounded queue.
- Robust frame handling: CR-delimited stream parser, multi-frame responses, real **BCC** generation and verification.
- Large ranges are **split automatically** so every command fits a single frame (`%` 118 chars or `<` 2048 chars).
- **Write nodes**: WD, WCC, WCS, WS, WK. New read node: RCP. Raw command node.
- Data types: `int16`, `uint16`, `int32`, `uint32`, `float32`, `hex`, `bits`, `string`.
- Bug fixes: RS / RK sent the RR command, address `0` from `msg` was ignored, crashes when the config node was missing, ...
- No runtime dependencies (the `jsmewtocol` dependency is replaced by the built-in `lib/`).
- **Backwards compatible**: node types, properties and output format of 0.0.12 flows are unchanged.

See [CHANGELOG.md](CHANGELOG.md) for the full list.

## Install

In your Node-RED user directory (usually `~/.node-red`):

    npm install @tpro4391/node-red-tienho-mewtocol-panasonic

or use *Menu → Manage palette → Install* and search for `tienho-mewtocol`. Restart Node-RED afterwards.

> This package is a reworked fork of [node-red-contrib-mewtocol](https://github.com/oleg31337/node-red-contrib-mewtocol)
> and uses the **same node types** (`mewtocol-rd`, ...), so existing flows keep working.
> Uninstall `node-red-contrib-mewtocol` first – both packages cannot be installed at the same time.

Requires Node-RED ≥ 2.0 and Node.js ≥ 14.

## Nodes

| Node | Command | Description |
|------|---------|-------------|
| **RD**  | `RD`  | Read data registers DT (D), link registers LD (L), file registers FL (F) |
| **RCC** | `RCC` | Read contact words X, Y, R, L |
| **RCS** | `RCS` | Read one contact bit X, Y, R, L, T, C |
| **RCP** | `RCP` | Read a list of contact bits, e.g. `X0, Y1A, R100F, T5` (auto split per 8) |
| **RS**  | `RS`  | Read timer/counter set values |
| **RK**  | `RK`  | Read timer/counter elapsed values |
| **RR**  | `RR`  | Read system registers |
| **RT**  | `RT`  | Read PLC status (type, version, RUN/PROG, error flags) |
| **WD**  | `WD`  | Write data / link / file registers |
| **WCC** | `WCC` | Write contact words Y, R, L |
| **WCS** | `WCS` | Write one contact bit Y, R, L |
| **WS**  | `WS`  | Write timer/counter set values |
| **WK**  | `WK`  | Write timer/counter elapsed values |
| **RAW** | any   | Send any command body, e.g. `RDD0000000009` |
| **DLL** | `#3A`, `RD` | Data Logger Light: load configuration, read all points, telemetry JSON (ThingsBoard) |
| **FP7 tags** | `RD` | FP7 dynamic Modbus program (FP7 Modbus Configurator): tag list (device + unit key) and values/status → telemetry JSON |
| **FP7 log sync** | FTP | Back-fill from the FP7 SD-card data logging CSV files after a lost connection |

Every node has two outputs: **1 = result**, **2 = error**.

### Message properties

`msg.station`, `msg.area`, `msg.startaddress`, `msg.endaddress`, `msg.address`, `msg.addresses`, `msg.datatype`
override the node settings (`0` is a valid value). All other message properties are kept.

Read nodes put the data in `msg.payload` – a single value or an array (enable *Always output an array* to always get an array).
Write nodes take the data from `msg.payload` and pass the message on unchanged after the PLC acknowledged it.
Every result also carries `msg.mewtocol` (command, station, area, start, end, ...).

The error output receives a copy of the input message with `msg.error` (text), `msg.errorCode`
(`EPARAM`, `EPLC`, `ETIMEDOUT`, `ECONN`, `EBCC`, `EPROTO`, `EQUEUEFULL`, `ECLOSED`, `ECONFIG`) and,
for errors returned by the PLC, `msg.plcErrorCode` (e.g. 61 = data error, 66 = address error). Errors are also
reported to *Catch* nodes.

### Addresses

- Registers / words: decimal word number (`DT100` → area `D`, address `100`).
- Contact bits (X, Y, R, L): word + hexadecimal bit, e.g. `100A` = R100A (word 100, bit 10), `1F`, `5`.
- Timer / counter contacts (T, C): timer/counter number.
- 32-bit types use two consecutive words, low word first (Panasonic `DDT` order).

### Connection settings

| Setting | Default | |
|---------|---------|-|
| Host / Port | – / 9094 | PLC address |
| Timeout | 5000 ms | connect and response timeout |
| Frame | Standard `%` | `Extended <` = 2048 chars per frame, fewer round trips (FP-X, FP0R, FP7 ...) |
| BCC | on | compute and verify the block check code |
| Keep connection open | on | persistent socket + auto reconnect; off = close when idle |
| Max queue | 100 | waiting commands before `EQUEUEFULL` |

## Data Logger Light (DLL) → ThingsBoard

The **DLL** node reads the logging configuration of a Panasonic *Data Logger Light* (register names, units, data
styles, scale factors – the same data Configurator DL shows) and then polls the current value of every registered point.
Only the IP address is required.

1. Enter the DLL IP and press **Read config** in the edit dialog: device, logging files and units are listed and
   the key map is pre-filled.
2. On deploy the configuration is read **once** and saved as JSON + CSV
   (`<userDir>/mewtocol-dll/<ip>.json`). Later deploys reuse the file; send `msg.topic = "reload"` to read it again.
3. Every input message reads all points (file N, registration k → `DT[(N-1)*1000 + (k-1)*2]`, max 26 words per command)
   and outputs for example:

```json
{
  "AM-1-1": { "m3": 123, "m3/h": 87, "temp": 30.5, "press": 0.77 },
  "AM-1-2": { "m3": 125, "m3/h": 88, "temp": 31.5, "press": 0.55 }
}
```

Each device also gets `"connect": true/false` (DLL status relays R200–R35F for COM2, R0–R15F for COM1, bit = Modbus unit no.). Values of an offline device are sent as `null` (option: keep the 0 from DT, or send only `connect`).

Keys come from the unit (or the logging file name) and can be renamed with the key map, e.g. `°C=temp`, `kPa=press`.
Output formats: device object (above), **ThingsBoard gateway** (`{"AM-1-1":[{"ts":…,"values":{…}}]}` for MQTT topic
`v1/gateway/telemetry`), flat (`{"AM-1-1.m3":123}`) or a detailed list.
Example flow: *Import → Examples → dll-thingsboard*.

The configuration file can also be written by hand (CSV columns `fileNo,regNo,name,unit,dataStyle,scaleOn,scale`)
and selected with *Config = File only*.

Library use:

```js
const MewtocolClient = require('@tpro4391/node-red-tienho-mewtocol-panasonic');
const dll = require('@tpro4391/node-red-tienho-mewtocol-panasonic/lib/dll');
const plc = new MewtocolClient({ host: '192.168.31.112', maxReadWords: 26 });
const cfg = await dll.readConfig(plc);
const payload = dll.buildPayload(await dll.readValues(plc, cfg), { keyMap: '°C=temp,kPa=press' });
```

## FP7 tags (FP7 Modbus Configurator) → server

The **FP7 tags** node reads a Panasonic FP7 running the *dynamic Modbus master* program that is configured with
**FP7 Modbus Configurator** (arrays `actives`, `values`, `keys`, `status`, `names` in DT). It connects with
MEWTOCOL-COM over TCP – default port `9094`, any port can be set (e.g. 60001–60010 when configured on the PLC).

1. Enter the PLC IP / port and press **Read tags**: number of active tags, devices and keys are listed.
2. Every poll (any input message) reads only `values` + `status` of the active tags and sends:

```json
{
  "AM-1-1":    { "A_Nm3": 144370.4, "A_Nm3h": 446.89, "TEMP": 28.5, "P_kPa": 497.8, "connect": true },
  "ADL400_VP": { "U1": 231.2, "U2": 229.9, "U3": 230.4, "kWh": 1520.4, "connect": true }
}
```

* **Device** = tag name (`names`, the *Device* column of the configurator); tags with the same name are grouped.
* **Key** = key name of the code in `keys` (1 = `kWh`, 3 = `I1`, 7 = `U1`, 150 = `A_Nm3` … same list as
  `unit_keys.csv`). Optional **Key map** to rename: `A_Nm3=m3Air`, `151=flowAir`, `AM-1-1.TEMP=tempIn`.
  **Key list**: path of the configurator's `unit_keys.csv` if you added your own codes.
* `"connect"` from the `status` array (1 OK / 0 offline / -1 not read yet); a device is `true` only when all its tags are OK.
  Values of tags that are not OK are `null` (option: keep / omit).
* Values are REAL: rounded to REAL precision (7 significant digits) or a fixed number of decimals.
* The tag list is read on deploy, every 600 s (configurable) and on `topic = "reload"`, and cached in
  `<userDir>/mewtocol-fp7/` so the node starts while the PLC is offline. Use the *Extended* frame for many tags.
* Output formats: device object, ThingsBoard gateway, flat, list. Example flow: `examples/fp7-thingsboard.json`.

### Memory map v3 / V4 (since 1.5.0)

| Memory map | PLC program | Addresses |
|---|---|---|
| **Standard v3 / V4** (default for new nodes) | FP7 Modbus Configurator v3 / v4, 1000 or 2000 tags | DT = 1000 + k × N: actives k0, ports k1, idModbus k2, addrs k3, fcodes k4, types k5, swaps k6, keys k7, scales k8 (REAL), values k10, status k12, names k13 |
| v2 / custom (nodes made before 1.5.0) | original 1000-tag program | actives DT1000, values DT8000, keys DT10000, status DT11000, names DT12000 |

* `status = 2` (v3): the meter answers but the value is invalid (NaN / Inf, divide by 0). The value is `null`,
  the device stays `"connect": true`, `msg.fp7.badData` counts these tags.
* **Calculated tags (V4, Port = CALC)**: the PLC computes them from other tags (`=T3+T7`, `=SUM(T10:T20)*0.001` …).
  They are sent like any other tag; the tag list shows `calc: true, op, sourceA, sourceB, formula`.
* The tag list (output 2 / CSV cache) contains `fcode`, `scale` and `type` (incl. `Float2x100`) for v3.

## FP7 log sync (SD card → back-fill after a lost connection)

The FP7 logging function writes CSV files to the SD card (e.g. folder `/LOG1`, one file per day:
`kW_Tram1261218_001500.csv`: data names, units, then one line per record `2026/12/18,00:15:00,0.663,...`).
The **FP7 log sync** node downloads these files from the FP7 built-in **FTP server** and sends the records that the
live path missed – with their original time stamps – in the same format as the FP7 tags node:

```json
{ "PM-MDB-1-1-1.1": { "kW": 0.663 }, "PM-MDB-1-1-1.2": { "kW": 1.477 } }      msg.timestamp = 1797527700000, msg.backfill = true
```

* **Mode "Fill gaps"** (default): every 60 s the node checks that the FTP server answers (banner only, no login).
  After an outage longer than *min gap* (PLC / network down, or Node-RED stopped), it downloads only the files of
  that period and sends the records between the last successful check and the recovery. Gaps are stored on disk and
  retried until filled. Wire the error output of the FP7 tags node into it to mark the link down at once.
* **Mode "All"**: sends every new record exactly once (e.g. a 15-minute table in a database).
* `msg.from` / `msg.to` (`"2026-12-18 08:00"`) back-fills any range on demand.
* Device = data name (row 2), key = unit (row 6): create the logging list with *Export for Datalogger* of
  FP7 Modbus Configurator (Data name = Device, Unit = key). Several files / folders with the same time stamp are
  merged into one message. ThingsBoard format puts the record time in `ts`.
* FTP: passive or active mode, user / password stored as Node-RED credentials, no extra npm dependency.
* Example flow (live + back-fill → ThingsBoard): `examples/fp7-log-backfill.json`.

### Many PLCs / DLLs in one Node-RED

Use one FP7 / DLL node per device; each node has its own TCP connection and queue, so a slow or offline device
never blocks the others. A poll that arrives while the previous read of the same node is still running is skipped
(status *busy*), so choose a poll interval longer than the read time shown in `msg.fp7` / the node status.
Tested with 50 nodes × 100 tags polled every second (5 devices offline): ~5 % CPU, ~250 MB RSS, event loop p99 14 ms.

## Using the library without Node-RED

```js
const MewtocolClient = require('@tpro4391/node-red-tienho-mewtocol-panasonic');
const plc = new MewtocolClient({ host: '192.168.1.5', port: 9094, timeout: 3000 });

const words = await plc.readWords('RD', 1, 'D', 0, 9);          // raw uint16 words
await plc.writeWords('WD', 1, 'D', 100, [1, 2, 3]);
await plc.writeBit(1, 'R', '10', true);
const bits = await plc.readBits(1, ['X0', 'Y1A', 'R100F']);
const status = await plc.readStatus(1);
await plc.close();
```

The `jsmewtocol` style API (`new MewtocolClient(host, port, timeout)`, `RD`, `RCS`, `RCC`, `RS`, `RK`, `RR`, `RT`, `destroy`) is also available.

## Tests

    npm install
    npm test

The tests run against a built-in PLC simulator (`test/mock-plc.js`) and FTP server (`test/mock-ftp.js`) including TCP fragmentation,
multi-frame responses, BCC errors, timeouts, dropped connections and a PLC that accepts only one socket.

## License

See [LICENSE](LICENSE). Based on [node-red-contrib-mewtocol](https://github.com/oleg31337/node-red-contrib-mewtocol) © Oleg Aroslanov (oleg31337), used under its MIT-style license with attribution. Version 1.0 rework by Tpro4391.

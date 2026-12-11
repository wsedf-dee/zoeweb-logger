# Diagnostic parameter inventory

Scope: every field definition ZoeWeb can decode, as shipped in `assets/<car>/`
(CanZE databases, loaded by `js/core/ecus.js` → `js/core/fields.js`). The counts
below come from `generate-inventory.mjs`, which uses the app's own
`FieldRegistry`. It applies the same first-SID-wins de-duplication and the same
`_Fields.csv`-then-per-ECU load order as `VehicleDb.load()` **[VERIFIED]**.

The DDT4All "Expert" mode (`js/core/ddt.js`) is **not** counted. It works on ECU
definition files that the user loads at runtime and that are not in the
repository **[VERIFIED]**.

## 1. What a "parameter" is in this codebase

A parameter is one `Field` (`js/core/fields.js`) **[VERIFIED]**:

- **Identity (SID):** `frameId.startBit` for CAN free frames, `frameId.responseId.startBit` for diagnostic (ISO-TP) fields, or an explicit alias in CSV column 0. Ph2 and Twingo use the alias to map the Ph1 well-known SIDs onto their own frames.
- **Transport:** a *free frame* is a CAN broadcast frame that the app captures passively with `ATCRA` + `ATMA`. A *diagnostic* field is decoded from the response to a request (`requestId`) sent to an ECU.
- **Decoding:** `value = (raw − offset) × resolution` over the bit range `from..to`, with signed, string and hex-string options. An all-ones field wider than 4 bits decodes to `NaN` ("unavailable"). Enum labels come from column 12.
- Several fields share one request. The poller sends **one request per (ECU, requestId)** and decodes every field of that response together. That makes the *request* the unit of polling cost, not the field.

## 2. Totals per vehicle [VERIFIED]

| Car (`assets/` dir) | ECUs listed | ECUs with a field file | Fields total | Read-only fields¹ | Distinct read requests | Free-frame IDs | Well-known SIDs resolved² |
|---|---:|---:|---:|---:|---:|---:|---:|
| Zoe Ph1 (`ZOE`) | 21 | 15 | 8,979 | **8,564** | 1,707 | 59 | 92 / 92 |
| Zoe Ph2 / ZE50 (`ZOE_Ph2`) | 29 | 26 | 39,486 | **38,397** | 10,200 | 0 | 69 / 92 (17 missing, 6 placeholder) |
| Twingo III Ph2 (`Twingo_3_Ph2`) | 29 | 11 | 9,195 | **8,800** | 2,384 | 0 | 18 / 92 (60 missing, 14 placeholder) |
| Twizy (`Twizy`) | 3 | 0 | 38 | **24** | 15 | 0 | 0 / 92 (78 missing, 14 placeholder) |
| **All** | | | **57,698** | **55,785** | | | |

¹ Read-only means CAN free frames plus diagnostic fields whose request is service
`21` (KWP ReadDataByLocalIdentifier) or `22` (UDS ReadDataByIdentifier). Fields
on the request `999999` are excluded. That value is a CanZE "dummy" placeholder
that no ECU answers.
² `js/core/sid.js` has 92 non-virtual well-known SIDs. The screens use them. A
missing SID shows "n/a" on screen.

### 2.1 By service (all fields, including non-read services) [VERIFIED]

| Service | Ph1 | Ph2 | Twingo | Twizy |
|---|---:|---:|---:|---:|
| CAN free frame (passive) | 373 | 0 | 0 | 0 |
| `21` ReadDataByLocalId (KWP2000) | 6,013 | 2,007 | 2,986 | 12 |
| `22` ReadDataByIdentifier (UDS) | 2,178 | 36,390 | 5,814 | 12 |
| `19` ReadDTCInformation | 354 | 929 | 329 | 0 |
| `10` DiagnosticSessionControl | 33 | 94 | 30 | 0 |
| `14` ClearDiagnosticInformation | 15 | 32 | 11 | 0 |
| `3E` TesterPresent | 12 | 27 | 11 | 0 |
| `999999` placeholder | 0 | 7 | 14 | 14 |
| malformed request id (`1s`, Ph1 Parking-Sonar) | 1 | 0 | 0 | 0 |

The `19`/`10`/`14`/`3E` entries are fields the database defines on *control*
responses. A logger must never schedule them. `14` clears DTCs and `10` changes
the ECU session.

### 2.2 By functional category (read-only fields only)

Categories come from a **keyword + ECU heuristic** in the generator. They are
there to size the work, not to be an authoritative taxonomy **[ASSUMPTION]**.
The large "other" bucket is mostly gateway, radar, body-computer and hands-free
data, which matter little for battery or charging work.

| Category | Ph1 | Ph2 | Twingo | Twizy |
|---|---:|---:|---:|---:|
| cell-voltage | 112 | 363 | 0 | 0 |
| cell-balancing | 13 | 317 | 2 | 0 |
| battery-temperature | 181 | 62 | 84 | 0 |
| battery-soc-soh-energy | 258 | 384 | 13 | 0 |
| battery-voltage-current | 93 | 73 | 38 | 0 |
| battery-other (LBC, unclassified) | 632 | 716 | 1 | 1 |
| charging | 565 | 2,200 | 303 | 1 |
| 12v-dcdc | 45 | 66 | 26 | 0 |
| thermal-climate | 1,166 | 1,262 | 719 | 0 |
| drivetrain-motor | 160 | 765 | 120 | 0 |
| vehicle-speed-odometer | 251 | 1,560 | 187 | 0 |
| counters-statistics | 774 | 2,972 | 964 | 0 |
| identification-config | 635 | 2,508 | 941 | 21 |
| status-flags | 989 | 3,065 | 791 | 0 |
| protocol-control | 0 | 1 | 1 | 0 |
| other | 2,690 | 22,083 | 4,610 | 1 |
| **Total** | **8,564** | **38,397** | **8,800** | **24** |

`battery-charging-parameters.csv` holds the subset in the first eight categories,
restricted to the battery, charger, EVC, PEB/inverter ECUs and free frames:
**5,719 rows** (Ph1 1,787 · Ph2 3,797 · Twingo 133 · Twizy 2) **[VERIFIED]**.

### 2.3 Fields per ECU, battery and charging relevant [VERIFIED]

| ECU | Ph1 (request→response) | Ph1 fields | Ph2 (29-bit request→response) | Ph2 fields |
|---|---|---:|---|---:|
| LBC: battery management | `79b→7bb` | 1,757 (84 requests) | `18dadbf1→18daf1db` | 2,444 |
| LBC2: second battery controller | `796→7b6` | 6 (identification only) | `18dadcf1→18daf1dc` | 342 |
| BCB-OBC: on-board charger | `792→793`, **session required = 1** | 218 (121 requests) | `18dadef1→18daf1de` | 253 |
| EVC / EVC-HCM-VCM: vehicle controller | `7e4→7ec` | 1,159 | `18dadaf1→18daf1da` | 2,366 |
| PEB / INV-ME: power electronics | `75a→77e` | 123 | `18dadff1→18daf1df` | 353 |
| PLC-PLGW: power-line gateway (CCS) | n/a | n/a | `7d8→7c8` | 1,519 |
| Free frames (EVC broadcast) | `1fd 427 42a 42e 430 432 5d7 62d 638 654 656 65b …` | 114 (EVC) of 373 | none | 0 |

## 3. Car-specific findings

- **Zoe Ph1 has the most complete database for logging** **[VERIFIED]**. All 92 well-known SIDs resolve. The 96 cell voltages come from **two** multi-frame requests (`2141` → cells 1–62, `2142` → cells 63–96). The 12 module temperatures come from one request (`2104`). Balancing comes from `2107`.
- **Zoe Ph2** **[VERIFIED]**
  - It has no free frames: every value costs a diagnostic request over 29-bit addressing (`ATSP7` + `ATCP`).
  - Per-cell data is **one DID per cell**. The database defines per-cell voltage DIDs from `229021` up to `229128` (256 names matched `Cell n Voltage`) and 33 per-sensor temperature DIDs. A full cell sweep therefore costs at least 96 requests, against 2 on Ph1.
  - The Battery screen hard-codes the Ph1 SIDs `7bb.6141.*` / `7bb.6104.*` (`js/screens/screens.js`). Those SIDs don't exist in the Ph2 registry, so the heatmaps stay empty on Ph2.
  - `MaxCellVoltage`, `MinCellVoltage`, `ACPilotAmps`, `ChargingPower` and `ChargingStatusDisplay` don't resolve. `HvKilometers` and `CurrentUnderLoad` resolve only to the `999999` placeholder.
- **Twingo III Ph2** **[VERIFIED]**
  - `_Ecus.csv` lists `LBC-(EV)`, `(H)-EVC` and `VCCU`, but the repository has **no field file** for them. Only the 8 generic identification fields per ECU from `_Fields.csv` exist.
  - HV battery SOC, SOH, cell and pack values are therefore **not available** from the shipped database. `TractionBatteryVoltage`/`Current` are placeholders.
  - What remains is charger data (BCB-OBC, 221 fields) and PEB/DC-DC data (354 fields).
- **Twizy** **[VERIFIED]**: the database has only identification reads (`2180`, `22F18A`, `22F194`, `22F195`, `22F1A0`) for the cluster, LBC and charger, plus 14 placeholders. No battery or charging telemetry can be logged from it.

## 4. Most useful parameters for battery and charging analysis

Definitions below are quoted from the database **[VERIFIED]**. That the values are
correct on a real car is **not** verified (see section 5). The tiers are a
**[RECOMMENDATION]** for logging cadence.

### 4.1 Zoe Ph1 (primary target)

| Tier | SID | ECU · request | Meaning (DB name) | Scaling (res / offset / unit) |
|---|---|---|---|---|
| fast | `7ec.623203.24` | EVC `223203` | Traction battery voltage | 0.5 / 0 / V |
| fast | `7ec.623204.24` | EVC `223204` | Traction battery current | 0.25 / 32768 / A |
| fast | `42e.0` | free `42e` | State of Charge (user) | 0.02 / 0 / % |
| fast | `42e.56` | free `42e` | Charging power | 0.3 / 0 / kW |
| fast | `42e.38` | free `42e` | Charging pilot current | 1 / 0 / A |
| fast | `42e.44` | free `42e` | HV battery temperature | 1 / 40 / °C |
| virtual | `DcPowerIn` / `DcPowerOut` | computed | V × I / 1000 (`js/core/virtual.js`) | kW |
| medium | `7bb.6103.192` | LBC `2103` | Real SOC | 0.01 / 0 / % |
| medium | `7bb.6103.96` / `.112` | LBC `2103` | Max / min cell voltage | 0.01 / 0 / V |
| medium | `7bb.6101.336` | LBC `2101` | Max charge (input) power | 0.01 / 0 / kW |
| medium | `427.40` / `427.49` | free `427` | Available charging power / available energy | 0.3 kW / 0.1 kWh |
| medium | `654.2`, `654.32`, `654.42` | free `654` | Plug connected, time to full, range | – / min / km |
| medium | `65b.41` | free `65b` | Charging status display (enum) | – |
| medium | `793.625063.24` | BCB `225063` | Charger supervisor state | enum |
| medium | `793.622001.24`, `…62503a`, `…62503b` | BCB | Mains phase 1/2/3 current RMS | A |
| medium | `793.62502c/d/e.24` | BCB | Mains phase 1/2/3 voltage (raw) | V |
| medium | `793.62504a.24` | BCB | Mains active power consumed | W |
| medium | `793.625017.29` | BCB | Mains current type | enum |
| medium | `793.625026.24` | BCB | J1772 control pilot duty cycle | % |
| medium | `7ec.622005.24` | EVC `222005` | 12 V battery voltage | 0.01 / 0 / V |
| medium | `7ec.623024.24` / `.623025.24` | EVC | DC-DC output voltage / current | 0.1 V / 1 A |
| slow | `7bb.6141.*`, `7bb.6142.*` | LBC `2141`/`2142` | 96 cell voltages | 0.001 / 0 / V |
| slow | `7bb.6104.32 … 7bb.6104.296` | LBC `2104` | 12 module temperatures | 1 / 40 / °C |
| slow | `7bb.6104.600` | LBC `2104` | Average battery temperature | 1 / 40 / °C |
| slow | `7bb.6107.*` | LBC `2107` | Cell balancing switches | flags |
| session | `7ec.623206.24` | EVC `223206` | SOH | 1 / 0 / % |
| session | `7bb.6161.96` / `.120` | LBC `2161` | Battery km / lifetime kWh | km / kWh |
| session | `7bb.6166.48` / `.64` | LBC `2166` | Full / partial charge counters | count |
| ~~session~~ | `7bb.6162.16` | LBC `2162` | Battery serial — **never logged** (identifying; excluded since 2026-12-11) | string |
| session | `793.625062.24` | BCB `225062` | Mains ground resistance | Ohm |
| session | `7ec.622006.24` | EVC `222006` | Odometer | km |

Lower-priority Ph1 extras for deeper battery studies, all in the CSV:

- LBC `2161` per-group SOHP values.
- LBC `2160`, `2165`, `2168`/`2169`: SOHE estimator internals.
- LBC `2130`–`2134`: history of the last charge/drive operations (`MSN_HIS`, 195 fields each).
- LBC `2143`: busbar voltages.
- LBC `221404`–`221427` (UDS-style): isolation impedance, min/max cell number, BMS state.
- BCB: interlocks, leakage currents, IGBT and filter temperatures.

### 4.2 Zoe Ph2 equivalents (aliased SIDs that resolve) [VERIFIED]

| Well-known SID | Resolves to | DB name |
|---|---|---|
| `TractionBatteryVoltage` | LBC `229005` | Pack voltage (LBC CAN value) |
| `TractionBatteryCurrent` | **EVC** `2221cc` | High voltage battery current measured (consolidated) |
| `RealSoC` | LBC `229001` | Real State of Charge |
| `UserSoC` / `SoC` | LBC `229002` | Battery USOC |
| `SOH` | LBC `229003` | Battery SOH (SOHE avg) |
| `AvailableEnergy` | LBC `2291c8` | Available Energy |
| `HvTemp`, `AverageBatteryTemperature` | LBC `229012` | Average temperature |
| `TotalKWh` | LBC `229243` | Cumulated energy in charge |
| `CounterFull` | LBC `229210` | Overall number of complete charges |
| `SupervisorState` | BCB `225063` | Supervisor state |
| `Aux12V` | EVC `222005` | Battery voltage 14 V |
| `PlugConnected` | EVC `222b85` | Mains plug presence |
| `AvailableChargingPower` | EVC `22300f` | Available charging power AC |

Useful Ph2 extras without a well-known SID:

- LBC `229007`/`229009`: max/min cell voltage. `229008`/`22900a`: index of the max/min cell.
- LBC `229013`/`229014`: min/max temperature. `229018`: max charge power.
- LBC `229019`: end-of-charge flag.
- LBC `22900e`/`22900f`: generated/available power after restriction.
- LBC2 `229015`: isolation impedance.
- EVC `223006`/`22300a`: CCS EVSE power/current limits.

## 5. Parameters that need vehicle verification

Nothing in this inventory has been confirmed on a car in this analysis. The items
below carry **specific** risk and must be checked first **[RECOMMENDATION]**:

1. **Every Ph2 alias mapping.** The SID-to-DID mapping is defined in the CSV, but nobody has confirmed the ZE50 answers each DID. Two cases need particular care:
   - `TractionBatteryVoltage` (LBC) and `TractionBatteryCurrent` (EVC) come from different ECUs, so `DcPowerIn/Out` multiplies samples taken at different times.
   - `TotalKWh` is mapped to *cumulated energy in charge*. On Ph1 the same SID means energy *delivered over battery life*, so the two values may not be comparable.
2. **BCB-OBC on Ph1.** `_Ecus.csv` marks it `session required = 1`, but the poller never opens a session (section 3 of the polling analysis). Whether the `22 50xx` reads answer in the default session must be tested.
3. **`1fd.0` "12V Battery Current?"** The question mark is in the database name itself. The unit is `%` and the resolution is 0.390625, which doesn't fit a current, so the meaning is uncertain. Exclude it until verified.
4. **Ph2 per-cell DIDs.** 256 cell-voltage names are defined, while a ZE50 has 96 series cell groups (**[ASSUMPTION]**, from public specs). Which DIDs answer, and how fast, must be measured.
5. **Free-frame availability.** Frames like `42e`, `427`, `654` and `65b` are EVC broadcasts. Whether they run while charging with the car "off", and through which OBD pins/bus, must be confirmed. The Tires screen already moved away from free frame `673` because it "isn't broadcast on all cars" (`js/core/sid.js` comment).
6. **Resolution and offset of the key values.** The voltage resolution is 0.5 V and the current resolution is 0.25 A. Check them against an independent meter during a charge and a drive.
7. **Enum fields** such as supervisor state, mains current type, charging status display and BMS state. Record the observed raw values so the enum lists can be checked.
8. **Twingo III.** The HV battery ECU has no field file. Its responses must be captured before any battery logging is possible on that car.
9. **LBC2 (Ph1).** Only identification fields are defined, and it's unknown whether the ECU is present on every Ph1 battery variant.
10. **The ECU wake state during AC charging, DC charging and parked sleep.** Find out which ECUs answer in each state. This decides what a charging log can contain at all.

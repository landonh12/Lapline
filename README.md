# Lapline

A fast, modern viewer for lap-timing logs: AiM RaceStudio2 `.drk` and raw `.dat` logger downloads (Solo, Solo DL, ...),
RaceStudio3 `.xrk` (MXS, Solo 2 DL, ...), Racelogic `.vbo` files from VBOX loggers and apps that export the format
(RaceChrono, Harry's LapTimer, TrackAddict, ...), and RaceChrono `.rcz` session exports.
It runs entirely in your browser: no install, no server, and your data never leaves your machine unless you sign in and save it to *My sessions*.

## Run it

**Online:** https://landonh12.github.io/Lapline/ works on any computer (Windows, Mac, Linux) in Chrome, Edge, Safari or Firefox.
Files are still read locally in the browser, and only uploaded when you save them to *My sessions*.

**Offline:** double-click `index.html` in a copy of this repo.

Then drag in one or more `.drk`, `.dat`, `.xrk`, `.vbo` or `.rcz` files. A Solo `.dat` (saved by RaceStudio2 next to the `.drk`) carries real GPS positions by itself. For `.drk` logs, also drop in the `.gpk` file with the same name (RaceStudio2 saves it next to the `.drk`) to get real GPS positions. On Windows, RaceStudio2 stores downloads in `C:\AIM_SPORT\RaceStudio2\DATA`.

**No logs handy?** Open the sample session on the start screen (or **+ Open a sample log** in the sidebar later):
a BMW at MotorSport Ranch, from a raw Solo DL `.dat` download in `samples/`. The link
https://landonh12.github.io/Lapline/?sample=msr opens it directly. Samples need the page served over http(s),
so they don't load from a double-clicked `index.html`.

## Features

- **Download straight from an AiM Solo / Solo DL** with the **From logger** button (Chrome or Edge, via WebUSB): pick sessions from the logger's memory (each listed with the date, start time and track from its first GPS fix) and they open right away, with real GPS. It only reads; nothing on the logger is changed or erased. On Windows, AiM's USB driver owns the logger, so use RaceStudio2 there; on a Mac it works without any driver.

- **Track map** colored by speed, with every compared lap's line and live cursor dots, drawn on **satellite imagery** when the
  laps have GPS positions (a Satellite / Plain toggle switches back to the plain shape). Hover the map to scrub through the lap;
  drag to pan, Ctrl+wheel or pinch to zoom, double-click to fit. Zooming a chart zooms the map to that section.
- **Lap overlays** against distance or time, with any channels, any number of chart panes.
  Each channel gets its own y scale. Drag, Ctrl/⌘+wheel or pinch to zoom (the plain wheel scrolls the page), shift+wheel or a sideways swipe to pan, double-click to reset;
  arrow keys nudge the cursor.
- **Braking and on-throttle points**: the **Brake/throttle** button on the Track card marks where each compared lap starts
  braking (▼) and gets back on the throttle (▲), in the lap's color. Braking points come from
  a brake channel if the log has one, else from where the car starts slowing; throttle points from a throttle/pedal channel
  (held open 0.3 s, so downshift blips don't count), else from where the speed starts rising (shown as "Accel"). Hover the button
  to see which channels were used.
- **Turn buttons**: one per corner of the reference lap (found from the shape of its line and numbered from the start/finish line,
  so they may not match a circuit's official turn numbers), each zooming the charts and the map from the braking zone to the exit.
  The numbers are also shown on the Track card. Click the highlighted turn or **All** to see the whole lap again.
- **Time delta** vs a reference lap (first selected; right-click a compared lap to make it the reference).
- **G-G diagram** for the visible range.
- **Cursor readout** of every channel for every compared lap.
- **Resizable top row**: drag the handle under the Track, G-G and At cursor cards (or focus it and use the arrow keys) to
  make them taller or shorter; double-click it to reset. The size is remembered.
- **Laps table** with lap and delta times, top speed, peak lateral and braking g, full-throttle %, max RPM, water and oil temps,
  plus a **theoretical best** built from the best of 12 equal-distance segments.
- **Channels table** with rate, sample count, % valid, and min/mean/max, so a dead sensor is obvious at a glance.
- Compare laps **across days and drivers**: open several files from the same track, even a mix of `.drk`, `.xrk` and `.vbo`.
  Different loggers often put the start/finish line in different places; when both laps have real GPS positions, Lapline re-cuts the compared lap at the reference lap's line (marked ALIGNED) so the traces and time delta line up,
  wherever on the track the two lines are. A shared lap from before this was added only carries a few seconds either side, so it is
  instead turned to start at the reference line by joining its end to its own start (marked ALIGNED\*: same lap time, one seam at its own line).
- Click a session header to view the **whole session** (handy for temps and battery).
- Imperial/metric toggle, light/dark theme, and **CSV export** of the selected laps.
- **My sessions** (optional): sign in with Google to save logs to your account, from files or straight from the logger,
  and open them again from any computer. Each session is saved with its track and configuration, car (year, make, model),
  start time and outside air temperature (historical weather from [Open-Meteo](https://open-meteo.com)). Runs on Supabase's
  free plan; see [`supabase/SETUP.md`](supabase/SETUP.md).
- **Shared laps** (optional): share individual laps from the Laps tab, and compare against laps other drivers shared
  at the same track (*Compare with shared laps* in the sidebar). A shared lap is a compact copy of that lap, plus up to half a lap
  either side so it can be lined up with loggers that put the start/finish line elsewhere (every channel, ~50–200 KB), shown with the driver's chosen name, car, track configuration, date and air temperature.
- **Setup** tab: standard channels (Speed, Throttle, Brake, Steering, RPM, Lateral/Longitudinal G, temperatures, …)
  that make laps from different loggers comparable. Lapline picks each one's source channel and scaling (a 0/1 brake
  switch and a 0–100 brake position both become 0–100 %; psi becomes bar); change any of them, and the choice is
  remembered for that log format. Charts, brake/throttle markers and lap stats use them. A shared lap brings the
  sharer's setup with it, and you can adjust it in Setup like your own logs: the choice is remembered for that driver.
- **RaceRender export**: in the Laps tab, *Export for RaceRender (AiM CSV)* writes each selected lap (or whole session) of a `.drk`
  or a logger download (`.dat`) as a RaceStudio2-format CSV ("AIM CSV File", 10 Hz, every logger channel plus
  `GPS_Latitude`/`GPS_Longitude`/`GPS_Elevation`), so RaceRender's AiM import reads it directly. No RaceStudio2 needed.
  A `.drk` needs its `.gpk` for positions; a `.dat` has its own. Both give the same columns, so one RaceRender project works with either.
  A `.dat` has no vehicle or driver name, and its altitudes are GPS (ellipsoid) heights, ~30 m off sea level in Texas.

## Notes and limits

- Lap times are the logger's precise line-crossing times (lap block offset +0x76), so they match RaceStudio2 to the millisecond.
- A `.drk` doesn't store latitude/longitude; Lapline reads them from the matching `.gpk`. Without it, the Track card falls back to a shape dead-reckoned from GPS speed/heading and that lap can't be placed on the satellite imagery.
- The Track card's satellite view loads tiles from Esri, so it needs an internet connection and Esri sees which area you're viewing (switch the card to Plain to avoid that). Your log data still stays in the browser.
- Scaling for the BMW CAN channels, GPS channels, batteries and internal accelerometers was calibrated against RaceStudio2 CSV exports.
  Channels from other ECUs/sensors whose type id isn't known yet are shown raw. Add them to `converter()` in `js/drk.js`.
- `.vbo` laps come from the start/finish line in the file's `[laptiming]` section (a `Finish` line too makes it a point-to-point run).
  Without one, the whole log is shown as a single lap. `.vbo` has no standard track or vehicle field; Lapline reads `Track:`, `Vehicle:` and `Driver:` lines from `[comments]` if present.
- Logger downloads have no track name. Lapline names them from an open file recorded at the same place, or from any named `.drk`, `.xrk`, `.vbo` or `.rcz` opened there before (remembered in this browser); otherwise the logger's session list shows the coordinates.
- RaceChrono `.rcz` CAN/OBD channel names were identified from a BMW E46 session; unknown channel types show as "Channel <id>". When CAN data arrives late (Bluetooth readers can lag seconds), Lapline estimates the delay from CAN vs GPS speed and shifts it, and says so.
- `.gpk` fixes are placed by their GPS time rather than the time the logger stored them (fixes often arrive late in bursts),
  so positions move smoothly. RaceStudio2's own CSV export uses the stored times, so its positions jump around a little.
- The pre-2006 `.drk` format (non-GPS loggers) isn't supported.

See `FORMAT.md` for the file layout.

## Legal

Lapline is an independent project. It is not affiliated with, endorsed by or supported by AiM Sports, Racelogic,
RaceChrono or any other logger or app maker. AiM, RaceStudio, Solo, VBOX, RaceChrono and other product names are
trademarks of their owners and are used here only to say which files and devices Lapline works with.
The file formats were worked out from log files and logger USB traffic for interoperability; no vendor code is included.

Released under the [MIT License](LICENSE), provided as-is with no warranty. Use the **From logger** download at your own risk.

# Seedline

Seedline creates a serpentine G-code path for a regular planting-sponge grid. It previews the hole positions, lets you skip individual holes, exports G-code, and can send commands to a USB-connected printer from a Chromium browser.

## Start Seedline

1. Install Python 3 if it is not already available.
2. Open PowerShell in the folder containing `index.html`.
3. Start a local web server:

   ```powershell
   py -m http.server 8000
   ```

   If `py` is unavailable, use `python -m http.server 8000`.

4. Open [http://localhost:8000](http://localhost:8000) in a current version of Chrome or Edge.

Keep the PowerShell server window running while you use the app. Press `Ctrl+C` there to stop the server.

## Configure your printer and seed motor

Open **Settings** before connecting the printer:

1. Select the printer's USB serial speed and line ending. The default speed is 115200 baud.
2. Set the acknowledgement text your printer returns after accepting a command. The default is `ok`.
3. If desired, enable homing and enter the homing command. Homing is off by default.
4. Confirm the units, positioning mode, movement command, wait command, and maximum X/Y travel for your firmware and machine.
5. In **At each hole**, enter the exact command sequence that places one seed. Seedline does not know the modified feeder's command, so this must be supplied by you. It sends each non-empty line as a printer command.
6. Optionally configure **After each hole** to retract or reset the mechanism after a seed.

Available command placeholders are `{x}`, `{y}`, `{z}`, `{safeZ}`, `{feed}`, `{index}`, `{row}`, and `{col}`. They are replaced with the current hole's coordinates, configured heights and speed, or 1-based hole/row/column numbers. Use one G-code command per line. Settings are saved in the current browser on this device.

## Set up a tray

1. Measure the center-to-center hole spacing in X and Y.
2. Place the sponge securely and use the printer controls to identify the nozzle coordinates over the center of its first hole.
3. Enter the row and column counts, first-hole X/Y, X/Y spacing, travel height, drop height, and move speed on **Tray setup**.
4. Check the preview. Click individual holes to skip or include them. The path runs in a serpentine pattern, alternating direction on each row.
5. Review the G-code preview or download it before connecting or starting a run.

The initial grid is **5 columns × 10 rows**, inferred from the example photo. The initial coordinate, spacing, height, speed, and bed-size values are example placeholders, not measurements of your printer or sponge. Replace them before moving the machine.

## Connect and run

1. Connect the printer to the computer over USB and click **Connect printer**.
2. Choose the printer's serial port in the browser prompt.
3. Start with a dry run: remove seeds or disable the feeder, secure the sponge, and verify the full motion path and heights.
4. Click **Start seed placement** and confirm the placement count. Seedline sends one command at a time and waits for the configured acknowledgement before continuing.

The stop control stops after the current hole's command sequence completes; it is not an emergency stop. Keep access to the printer's own stop control during operation.

## G-code file export

Use the copy or download controls beside **G-code preview** to copy the generated commands or save a `.gcode` file. The generated pattern includes configured positioning, homing, movement, wait, per-hole, and after-hole commands.

## Requirements and limitations

- Direct USB sending uses the browser's Web Serial API. Use Chrome or Edge on `localhost`; opening `index.html` directly as a file does not provide the required serial access.
- The printer must return the configured acknowledgement text for each command. Firmware with different serial behavior may need matching acknowledgement and line-ending settings.
- Seedline generates a regular rectangular grid from the coordinates and spacing you enter. It does not use a camera or automatically locate holes.
- Seedline cannot determine whether a configured G-code command is safe for your modified machine. Verify the command sequence and clearances with a dry run before planting.
- There is no server or cloud storage. Tray settings stay in the browser's local storage; exported G-code is saved by your browser.

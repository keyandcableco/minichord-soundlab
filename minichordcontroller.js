/* ============================================================================
 * minichordcontroller.js: Web MIDI transport to the minichord
 *
 * class MiniChordController: connects over Web MIDI (sysex), requests and
 * parses full settings dumps, sends single-parameter updates and bank
 * commands, and reports state through callbacks (onConnectionChange,
 * onDataReceived). Wire format: each value travels as two 7-bit bytes
 * (low % 128, high / 128); float parameters are scaled ×100 by the caller.
 *
 * Two pages: from firmware 31 a bank holds 512 settings. Page 0 (0-255) is the
 * dump every firmware sends, recognised by its length alone. Page 1 (256-511)
 * comes only when asked (control command 7), headed F0 7D 6D <page>, so a
 * tool that knows only page 0 drops it. This controller asks for page 1 after
 * each page-0 dump from such firmware and holds the dump until it comes, so
 * onDataReceived (and readBank) see the whole bank at once. 290-301 hold the
 * preset's name from firmware 50 (PresetMatch.storedName).
 * ========================================================================== */
class MiniChordController {
    constructor() {
      this.device = false;
      this.parameter_size = 256;   // page 0: the dump every firmware sends, and its length
      this.page_size = 256;
      this.full_size = 512;        // both pages, from page1_version
      this.page1_version = 31;     // firmware with page 1 (raw address-7 value, as firmwareVersion)
      this.names_version = 50;     // firmware that keeps the preset's name in 290-301
      // never written: their low byte would be a universal SysEx id (0x7E, 0x7F)
      this.reserved_adresses = [382, 383, 510, 511];
      // settings that belong to the instrument, not the preset: USB audio and
      // upside down (the firmware's pop leaves them alone too), as minicontrol
      this.instrument_adresses = [244, 384];
      this.has_page1 = false;      // whether the minichord answered for page 1
      this.pendingDump = null;     // a page-0 dump held for its page 1
      this.pendingTimer = null;
      this.page1_wait_ms = 500;    // page 0 goes on alone if page 1 doesn't come by then
      this.onPageReceived = null;  // (values by address, bank) for a page 1 with no dump held for it
      // The locks (firmware 76): settings the minichord keeps as its own,
      // whatever preset is loaded (master tuning, by default), reported on
      // control command 9 as 7D 6C, a count, then two bytes an address, 244 and
      // 384 first. A preset or bank written from here leaves them alone: one
      // written lands on the instrument, so on every bank.
      this.locks = new Set();
      this.has_locks = false;      // whether the minichord answered for its locks
      this.locks_version = 76;
      this.locksWaiters = [];      // refreshLocks() calls waiting on the answer
      this.color_hue_sysex_adress = 20;
      this.base_adress_rythm = 220;
      this.potentiometer_memory_adress = [4, 5, 6];
      this.modulation_adress = [14, 10, 12,16];
      this.volume_memory_adress = [2, 3];
      this.active_bank_number = -1;
      this.min_firmware_accepted = 0.02;
      this.firmware_adress = 7;
      this.float_multiplier = 100.0;
      this.MIDI_request_option = {
        sysex: true,
        software: false
      };
      this.onConnectionChange = null;
      this.onDataReceived = null;
      this.onNoteEvent = null;   // (role, type, note, velocity, channel) for the live "Play" view
      this.onBendEvent = null;   // (role, channel, 14-bit value): MPE pitch bends
      // when this app last asked for a dump, and the bank the last dump carried;
      // together they tell a bank being loaded from the device reporting its state
      this.dumpRequestedAt = 0;
      this.lastDumpBank = null;
      // true while banks are written (writeBank in soundlab.js): no dump re-centres then
      this.writingBanks = false;
      this.json_reference="../json/minichord.json";
    }

    // Initialize MIDI connection
    async initialize() {
      try {
        console.log(">> Requesting MIDI access");
        const midiAccess = await navigator.requestMIDIAccess(this.MIDI_request_option);
        console.log(">> MIDI access granted");
        this.handleMIDIAccess(midiAccess);
        midiAccess.onstatechange = (event) => this.handleStateChange(event);
        return true;
      } catch (error) {
        console.log(">> ERROR: MIDI access failed");
        console.error(error);
        return false;
      }
    }

    // Handle MIDI access
    handleMIDIAccess(midiAccess) {
      console.log(">> Available outputs:");
      for (const entry of midiAccess.outputs) {
        const output = entry[1];
        if (output.name.includes("minichord") && output.name.includes("1") || output.name === "minichord") {
          console.log(
            `>>>> minichord sysex control port [type:'${output.type}'] id: '${output.id}' manufacturer: '${output.manufacturer}' name: '${output.name}' version: '${output.version}'`
          );
          this.device = output;
          const sysex_message = [0xF0, 0, 0, 0, 0, 0xF7];
          this.dumpRequestedAt = Date.now();
          this.device.send(sysex_message);
        } else {
          console.log(
            `>>>> Other port [type:'${output.type}'] id: '${output.id}' manufacturer: '${output.manufacturer}' name: '${output.name}' version: '${output.version}'`
          );
        }
      }
      console.log(">> Available inputs:");
      for (const entry of midiAccess.inputs) {
        const input = entry[1];
        // Attach to every minichord input port. The device exposes two: the chord
        // port (Port 1, which also carries the SysEx parameter dump) and the harp
        // port (Port 2). We tag each by name so the "Play" view can tell chord
        // notes from harp notes; "single port mode" folds both onto Port 1.
        // (MINICHORD-REFERENCE.md §11.1)
        if (input.name.includes("minichord")) {
          const role = input.name.includes("2") ? "harp" : "chord";
          input.onmidimessage = (message) => this.routeMessage(role, message);
          console.log(
            `>>>> minichord input port [role:'${role}'] [type:'${input.type}'] id: '${input.id}' name: '${input.name}' version: '${input.version}'`
          );
        } else {
          console.log(
            `>>>> Other port [type:'${input.type}'] id: '${input.id}' manufacturer: '${input.manufacturer}' name: '${input.name}' version: '${input.version}'`
          );
        }
      }
      if (this.device === false) {
        console.log(">> ERROR: no minichord device found");
        if (this.onConnectionChange) {
          this.onConnectionChange(false, "Make sure the minichord is connected to the computer and turned on");
        }
      } else {
        console.log(">> minichord succesfully connected");
      }
    }

    // Handle MIDI state changes
    handleStateChange(event) {
      console.log(">> MIDI state change received");
      console.log(event);
      if (event.port.state === "disconnected" && this.device !== false && (event.port.name === "minichord Port 1" || event.port.name === "minichord")) {
        console.log(">> minichord was disconnected");
        this.device = false;
        this.dropPendingDump();
        this.has_page1 = false;
        this.has_locks = false;
        this.locks = new Set();
        if (this.onConnectionChange) {
          this.onConnectionChange(false, "> minichord disconnected, please reconnect");
        }
      }
      if (event.port.state === "connected" && this.device === false && (event.port.name === "minichord Port 1" || event.port.name === "minichord")) {
        console.log(">> a new device was connected");
        this.handleMIDIAccess(event.target);
      }
    }

    // Route an incoming MIDI message: a full SysEx dump goes to the parameter
    // handler (unchanged); short channel messages are decoded as note-on/off and
    // forwarded to onNoteEvent so the "Play" view can highlight buttons/strings.
    routeMessage(role, midiMessage) {
      const d = midiMessage.data;
      if (!d) return;
      if (d.length === this.parameter_size * 2 + 2) { this.processCurrentData(midiMessage); return; }
      // the locked addresses: F0 7D 6C <count>, two bytes an address, F7
      if (d.length >= 4 && d[1] === 0x7D && d[2] === 0x6C) { this.processLocks(d); return; }
      // a page past 0: F0 7D 6D <page>, two bytes a setting, F7
      if (d.length === this.page_size * 2 + 5 && d[1] === 0x7D && d[2] === 0x6D) { this.processPage(d); return; }
      if (d.length < 3) return;
      const status = d[0] & 0xF0;
      const channel = (d[0] & 0x0F) + 1;   // 1-16, as the device numbers them
      // With MPE output (addr 110) each voice has its own member channel, and a
      // pitch bend before its note-on carries the pitch the note number rounds.
      if (status === 0xE0) {
        if (this.onBendEvent) this.onBendEvent(role, channel, d[1] | (d[2] << 7));
        return;
      }
      if (status !== 0x90 && status !== 0x80) return;   // otherwise note messages only
      const type = (status === 0x90 && d[2] > 0) ? "on" : "off";
      if (this.onNoteEvent) this.onNoteEvent(role, type, d[1], d[2], channel);
    }

    // Process incoming MIDI data
    processCurrentData(midiMessage) {
      const data = midiMessage.data.slice(1);
      if (data.length !== this.parameter_size * 2 + 1) {
        console.log(">> Non-sysex message received, ignoring");
      } else {
        const processedData = {
          parameters: [],
          rhythmData: [],
          bankNumber: data[2 * 1],
          firmwareVersion: 0
        };

        for (var i = 2; i < this.parameter_size; i++) {
          const sysex_value = data[2 * i] + 128 * data[2 * i + 1];
          if (i === this.firmware_adress) {
            processedData.firmwareVersion = sysex_value;
            if (processedData.firmwareVersion < this.min_firmware_accepted) {
              alert("Please update the minichord firmware");
            }
          } else if (i < this.base_adress_rythm + 16 && i > this.base_adress_rythm - 1) {
            const j = i - this.base_adress_rythm;
            const rhythmBits = [];
            for (var k = 0; k < 7; k++) {
              rhythmBits[k] = !!(sysex_value & (1 << k));
            }
            processedData.rhythmData[j] = rhythmBits;
            // also keep the raw step mask in parameters[] so the editor's grid + preset
            // matching see the live pattern (otherwise 220-235 are undefined → the grid
            // falls back to the default pattern and presets never match the dump)
            processedData.parameters[i] = sysex_value;
          } else {
            processedData.parameters[i] = sysex_value;
          }
        }

        this.active_bank_number = processedData.bankNumber;

        // A faithful copy of the dump, taken before the pot and volume
        // re-centring below overwrites addresses 2-6. Backups need what the
        // bank actually holds, not the re-centred values.
        processedData.rawParameters = processedData.parameters.slice();
        // and the firmware version where the bank has it, so a backup records
        // the firmware it came from (minicontrol reads it there)
        processedData.rawParameters[this.firmware_adress] = processedData.firmwareVersion;
        processedData.rawParameters[1] = processedData.bankNumber;   // as the bank stores it, and minicontrol's backups have it

        // Re-centre the pot pickup memory (addrs 4-6) and section volumes (2-3)
        // when a bank is being loaded: a stale saved pot position would
        // otherwise fight the editor's values until the physical knob is moved.
        // Mirrors the official minicontrol app (MINICHORD-REFERENCE.md §6.2),
        // where a dump only ever arrived because the app had asked for one.
        //
        // The firmware now also sends a dump unasked, to report a change the
        // player made on the device -- the double tap, the key change combo --
        // and those arrive mid-performance, on the same bank. Re-centring then
        // wrote five parameters back into a playing instrument: the gain and
        // each knob's alternate target jumped to their centre values until the
        // knobs took over again, an audible blip on every double tap. So only
        // a dump this app asked for, or one carrying a different bank (the
        // preset buttons), is a bank load. A report is read and left alone.
        //
        // Nor while banks are being written: the dump of a bank loaded to be
        // written can come after that bank's values have gone out, or a bank or
        // two later still, and re-centring then went into the bank about to be
        // saved, over its own volumes and knob positions.
        const solicited = this.dumpRequestedAt && (Date.now() - this.dumpRequestedAt < 2000);
        const newBank = this.lastDumpBank !== processedData.bankNumber;
        this.dumpRequestedAt = 0;
        this.lastDumpBank = processedData.bankNumber;
        processedData.report = !solicited && !newBank;
        if (!processedData.report && !this.writingBanks) {
          for (const i of this.potentiometer_memory_adress) {
            this.sendParameter(i, 512);
            processedData.parameters[i] = 512;
          }
          for (const i of this.volume_memory_adress) {
            this.sendParameter(i, 0.5 * 100);
            processedData.parameters[i] = 0.5 * 100;
          }
        }

        // Firmware with page 1 sends it only when asked, so ask, and hold page 0
        // till it comes. A newer dump in the meantime takes the held one's
        // place, since page 1 always describes the live settings. Should the
        // answer be lost, page 0 goes on alone.
        this.dropPendingDump();
        if (processedData.firmwareVersion >= this.page1_version) {
          this.pendingDump = processedData;
          this.pendingTimer = setTimeout(() => {
            const held = this.pendingDump;
            this.pendingDump = null;
            this.pendingTimer = null;
            if (held) {
              console.log(">> page 1 didn't come: page 0 alone");
              this.deliverDump(held);
            }
          }, this.page1_wait_ms);
          this.requestPage(1);
        } else {
          this.has_page1 = false;
          this.deliverDump(processedData);
        }
      }
    }

    // Page 1 completes the dump held for it. With none held, the minichord sent
    // it by itself, or it answers a request whose dump a newer one replaced, and
    // onPageReceived hands it on, with the bank of the last dump (the firmware
    // sends page 0 on every bank change, so a page 1 describes that bank).
    processPage(d) {
      const page = d[3];
      if (page !== 1) return;
      this.has_page1 = true;
      const values = [];
      for (let i = 0; i < this.page_size; i++) values[this.page_size + i] = d[4 + 2 * i] + 128 * d[5 + 2 * i];
      const held = this.pendingDump;
      if (!held) {
        if (this.onPageReceived) this.onPageReceived(values, this.lastDumpBank);
        return;
      }
      this.dropPendingDump();
      for (let a = this.page_size; a < this.full_size; a++) {
        held.parameters[a] = values[a];
        held.rawParameters[a] = values[a];
      }
      held.hasPage1 = true;
      this.deliverDump(held);
    }

    dropPendingDump() {
      if (this.pendingTimer) clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
      this.pendingDump = null;
    }

    deliverDump(processedData) {
      if (processedData.firmwareVersion < this.locks_version) { this.has_locks = false; this.locks = new Set(); }
      else if (!this.has_locks) this.requestLocks();
      if (this.onDataReceived) this.onDataReceived(processedData);
    }

    // The locked addresses (control command 9), and the instrument's two.
    processLocks(d) {
      const n = d[3];
      const locks = new Set();
      for (let i = 0; i < n && 5 + 2 * i < d.length; i++) locks.add(d[4 + 2 * i] + 128 * d[5 + 2 * i]);
      this.locks = locks;
      this.has_locks = true;
      const waiting = this.locksWaiters;
      this.locksWaiters = [];
      waiting.forEach(fn => fn(locks));
    }

    requestLocks() {
      if (!this.device) return false;
      this.device.send([0xF0, 0, 0, 9, 0, 0xF7]);
      return true;
    }

    // Ask for the locks again and resolve once they come (or after waitMs with
    // the ones known): before a bank write, since a lock can have been set
    // since (from minicontrol, say). Firmware without locks resolves at once.
    refreshLocks(firmwareVersion, waitMs) {
      if (!this.device || !(firmwareVersion >= this.locks_version)) return Promise.resolve(this.locks);
      return new Promise(resolve => {
        let done = false;
        const finish = () => { if (!done) { done = true; resolve(this.locks); } };
        this.locksWaiters.push(finish);
        setTimeout(finish, waitMs || 500);
        this.requestLocks();
      });
    }

    // What a preset or bank written from here leaves as it is: the
    // instrument's own settings, and its locks.
    leavesAlone(address) {
      return this.instrument_adresses.includes(address) || this.locks.has(address);
    }

    // Ask for a page past 0 (control command 7).
    requestPage(page) {
      if (!this.device) return false;
      this.device.send([0xF0, 0, 0, 7, page, 0xF7]);
      return true;
    }

    // Whether a bank or preset write should carry this address: not the bank
    // number or the marker (0, 1), not reserved, page 1 only to firmware that
    // has it, and not a setting of the instrument's own or locked.
    writable(address) {
      if (address < 2 || address >= this.full_size) return false;
      if (this.reserved_adresses.includes(address) || this.leavesAlone(address)) return false;
      return address < this.page_size || this.has_page1;
    }

    // Whether the connected minichord keeps preset names (290-301).
    keepsNames(firmwareVersion) {
      return this.has_page1 && firmwareVersion >= this.names_version;
    }

    // Send parameter to device
    sendParameter(address, value) {
      if (address === 0 && value === 0) this.dumpRequestedAt = Date.now();   // command 0 asks for a dump
      if (!this.device) return false;
      const first_byte = parseInt(value % 128);
      const second_byte = parseInt(value / 128);
      const first_byte_address = parseInt(address % 128);
      const second_byte_address = parseInt(address / 128);
      const sysex_message = [0xF0, first_byte_address, second_byte_address, first_byte, second_byte, 0xF7];
      this.device.send(sysex_message);
      return true;
    }

    // Ask the device to dump its full live parameter set back to us (firmware
    // control_command case 0 = "report all data"). Same message sent on connect.
    // Used to re-sync the UI/patch with the device's current state, e.g. after a
    // hardware-side preset change that the device does not auto-report.
    requestCurrentData() {
      if (!this.device) return false;
      this.dumpRequestedAt = Date.now();
      this.device.send([0xF0, 0, 0, 0, 0, 0xF7]);
      return true;
    }

    // Ask the device to load a bank (firmware control_command case 4). The
    // physical preset buttons are otherwise the only way to change bank, so
    // without this a remote cannot walk the banks to read them.
    loadBank(bankNumber) {
      if (!this.device) return false;
      this.dumpRequestedAt = Date.now();   // the device reports the bank it loads
      this.device.send([0xF0, 0, 0, 4, bankNumber, 0xF7]);
      return true;
    }

    // Load a bank and resolve with its stored parameters. Chains onto the
    // existing callback for one dump rather than replacing it, so the editor
    // still updates as the device walks the banks.
    // `quiet` suppresses the normal data callback for this read. A bank walk
    // would otherwise drive a full editor rebuild twelve times in a couple of
    // seconds, which is slow and pointless: the caller refreshes once at the
    // end.
    readBank(bankNumber, timeoutMs, quiet) {
      if (!this.device) return Promise.reject(new Error("not connected"));
      // A dump held for its page 1 is from before this load. Of the bank asked
      // for, when that is the live one, it would pass for the bank's own, but
      // shows the settings as they stand: re-centred, or edited and not saved.
      // One still to come is replaced by the load's own dump before its page 1.
      this.dropPendingDump();
      return new Promise((resolve, reject) => {
        const previous = this.onDataReceived;
        let settled = false;
        let nudges = [];            // declared up front: both the handler and the
                                    // timeout clear them, and either can run first
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          nudges.forEach(clearTimeout);
          this.onDataReceived = previous;
          reject(new Error("timed out reading bank " + bankNumber));
        }, timeoutMs || 3000);
        this.onDataReceived = data => {
          if (previous && !quiet) previous(data);
          if (settled) return;
          // A dump says which bank it describes, and it has to be checked.
          // Loading a bank makes the device report on its own — load_config ends
          // with control_command(0, 0) — so a dump from the previous step of a
          // walk can still be in flight. Taking the first one that arrives reads
          // the bank BEFORE the one asked for, and once a walk falls behind it
          // stays behind: several slots end up holding one bank's values, and
          // writing them back copies that preset over the others.
          if (data.bankNumber !== bankNumber) return;
          settled = true;
          clearTimeout(timer);
          nudges.forEach(clearTimeout);
          this.onDataReceived = previous;
          resolve(data.rawParameters || data.parameters);
        };
        // Loading a bank does report back, but ask anyway in case the report is
        // missed or the firmware predates it. Repeated, since an early request
        // can be answered by a dump still describing the previous bank — which
        // is now ignored rather than accepted.
        this.loadBank(bankNumber);
        nudges = [80, 400, 900].map(ms => setTimeout(() => {
          if (!settled) this.requestCurrentData();
        }, ms));
      });
    }

    // Reset memory
    resetMemory() {
      if (!this.device) return false;
      const sysex_message = [0xF0, 0, 0, 1, 0, 0xF7];
      this.device.send(sysex_message);
      return true;
    }

    // Save current settings
    saveCurrentSettings(bankNumber) {
      if (!this.device) return false;
      const sysex_message = [0xF0, 0, 0, 2, bankNumber, 0xF7];
      this.device.send(sysex_message);
      return true;
    }

    // Reset current bank
    resetCurrentBank() {
      if (!this.device || this.active_bank_number === -1) return false;
      const sysex_message = [0xF0, 0, 0, 3, this.active_bank_number, 0xF7];
      this.device.send(sysex_message);
      return true;
    }

    // Check if device is connected
    isConnected() {
      return this.device !== false;
    }

    // Get device info
    getDeviceInfo() {
      return {
        connected: this.isConnected(),
        activeBankNumber: this.active_bank_number,
        parameterSize: this.parameter_size,
        colorHueAddress: this.color_hue_sysex_adress,
        baseAddressRhythm: this.base_adress_rythm,
        floatMultiplier: this.float_multiplier
      };
    }

  }

// explicit global export: the class is consumed by soundlab.js
window.MiniChordController = MiniChordController;

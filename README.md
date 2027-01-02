# OpenTrack

The head orientation of the DJI Goggles 3 (firmware 01.00.1600) or Goggles N3 (01.00.1500) as [OpenTrack](https://github.com/opentrack/opentrack)'s
**"UDP over network"** input, for games and simulators with head tracking. It replaces the head
tracking PC Display had.

```
goggles IMU ─► core.hub ─► opentrack ─┬─ UDP ─────────────────────────────────► PC (OpenTrack, port 4242)
                                      └─ link stream (USB) ─► tg run opentrack ─ UDP ─► 127.0.0.1:4242
```

Each datagram is OpenTrack's 48 bytes: six little-endian doubles `x y z yaw pitch roll`
(x, y, z in cm, always 0; angles in degrees, +yaw right, +pitch up, +roll right ear down), 100 per
second. Yaw has no fixed zero: it is relative to the moment the program started or last recentered.
Pitch and roll are gravity-referenced.

## Two ways to reach OpenTrack

**From the goggles over the network.** Switch *Send from the goggles* on and set *PC address* (an IPv4 address) and *UDP port* on the
mod's page in the web app or with `tg config opentrack host=192.168.4.2`, then switch OpenTrack on
(More → tinkerglass → Mods → OpenTrack). The goggles send UDP to that address over any network they
share with the PC: the Network mod's hotspot or Wi-Fi, or the USB RNDIS network. A changed address
or port takes effect within a second. The datagrams have no password or encryption.

**Over USB with the PC program.**

```sh
tg run opentrack                       # to OpenTrack on this computer, 127.0.0.1:4242
tg run opentrack --udp=192.168.1.20    # to OpenTrack on another computer
tg run opentrack --print [--hz=30]     # also print the pose
```

It starts the goggles' program and reads its link stream (`tg_stream.h`), which carries the same
48-byte packets, and sends each one as a UDP datagram. `r` recenters, `q` or Ctrl-C ends it, and the
goggles' program ends with it. It needs the tinkerglass USB mode and takes a free link interface.

In OpenTrack: *Input* = "UDP over network", port 4242, then the output for the game (freetrack 2.0
enhanced on Windows; Wine on Linux). Those settings are OpenTrack's own.

## Web panel

The mod's panel in the web app and the desktop app:

- **Start / Stop** at the top: switches OpenTrack on the goggles like its switch does (`opentrack serve`, ended with the quit byte `Q` on its stream).
- **Send from the goggles**: a switch (the `send` setting, saved at once) and, while it is on, the PC address and UDP port (`host` and `port`), checked and saved with Save.
- **Over USB**: *Start relay* runs `tg run opentrack --udp=HOST:PORT` on this computer (desktop app only; the first start
  downloads the program and asks once) and shows its pose. The program ends with the panel.
  In a browser, *Show the pose here* opens the link stream in the page instead, without a relay.
- The 3D pose view, a readout and a **Recenter** button (`r` to the program, `R` on the stream, or the goggles' menu action).
  The page watches for the program on the goggles and shows its pose as soon as it runs (switched on, or started by a host),
  trying again every two seconds and after it ended. It never starts the program by itself (Start does), and *Stop preview*
  ends the watch. Starting the relay stops the preview and resumes it when the relay ends.

## On the goggles

- The **OpenTrack** switch starts the program; a tap on it again stops it. The goggles' IMU stream
  runs only while a PC address is set or a PC is connected to the link stream (the hub starts the
  MCU stream for its first subscriber and stops it with the last).
- **Recenter** (a row on the mod's page) makes where the head points now straight ahead:
  `opentrack recenter` signals the running program. Over the stream a host sends the byte `R`, and `Q` ends the program.
- Home shows *Tracking* while samples arrive, *Waiting for the hub* when core.hub does not answer
  (the program tries again every second), and *Idle* when nothing wants the data.
- A program started by `tg run opentrack` replaces a running one (the switch is then off) and ends
  with its last client; one that no client reaches within 15 s ends too.
- The log is `run/opentrack/opentrack.log` (`tg logs --mod=opentrack`).

## Safety

The program never talks to the MCU or DJI's bus: it is a client of core.hub (`device/sdk/tg_hub.h`),
which starts and stops the MCU attitude stream and stops it when this program dies. It writes only
its own run folder and opens one UDP socket to the configured address. Recovery of a stuck stream:
`tinkerglass_hub -Z`. Not yet validated on goggles: host-tested against the host hub with its fake
MCU.

## Development

```sh
pnpm tg dev build --only=opentrack               # needs the Android NDK
pnpm tg dev push opentrack --yes --no-boot-start
pnpm tg dev host --dir=mods/opentrack            # build the program of tg run opentrack from host/index.ts
pnpm exec tsx --test --test-force-exit mods/opentrack/test/*.test.ts
```

`test/bridge.test.ts` builds the program for the host and runs it against the host hub (Linux with a
C compiler, e.g. in the container of `tg dev test`); `test/relay.test.ts` and `test/panel.test.ts` cover the PC side and the panel's logic.

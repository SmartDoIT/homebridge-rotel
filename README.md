# homebridge-rotel

Homebridge plugin for the **Rotel RC-1572MKII** preamp (tested against the protocol of software 3.04). It talks to the preamp over the network, so no serial cable is needed, and gives you in HomeKit:

- **Power**, on and standby
- **Input selection**, with names you choose
- **Volume**, as a slider, with a maximum you set (default 40 of the amplifier's 96 steps)
- **Mute**

It adds one accessory that shows up as a television-style tile in the Home app (power and inputs; the speaker has mute and the volume buttons of the iPhone remote), plus an optional "Volume" slider tile, so Siri understands:

> "Hey Siri, set the volume to 30 percent"

> "Hey Siri, turn off Rotel"

## How the volume works

The RC-1572MKII volume goes from 0 to 96. HomeKit sliders go from 0 to 100 %. The plugin maps 100 % to your **maximum volume** (default 40), so a slider, a scene or a Siri request can never push the volume past that value. If someone turns the knob higher on the amplifier itself, Home simply shows 100 %.

The volume slider is a light (the only slider the Home app offers for this): its brightness is the volume. Its on/off switch is mute: off means muted, and Home turns it on again when you move the slider. If you don't like this, set `volumeSlider` to `false`; mute and volume are still available inside the television tile and its remote.

## Install

In Homebridge UI, search for **Rotel** under Plugins and install it, or on the Homebridge machine:

```
sudo npm install -g homebridge-rotel
```

Restart Homebridge, then add the platform through the plugin settings in Homebridge UI, or in the config.

On the preamp, network control needs the unit to be connected to your network and have an IP address. Give it a fixed address (or a DHCP reservation in your router).

## Config

The minimum:

```json
{ "platform": "Rotel", "name": "Rotel", "host": "192.168.1.50" }
```

| Option | Default | Meaning |
|---|---|---|
| `host` | none | IP address or host name of the Rotel |
| `port` | `9590` | TCP control port |
| `maxVolume` | `40` | highest volume HomeKit can set, on the amplifier's 0 - 96 scale |
| `volumeSlider` | `true` | add the "Volume" slider tile |
| `volumeName` | `Volume` | name of the slider tile |
| `inputs` | all twelve | the inputs to show, in order, with your names |
| `pollSeconds` | `30` | how often the plugin asks for the state (minimum 5) |

`inputs` entries look like `{ "source": "opt1", "name": "TV" }`. Valid `source` values: `cd`, `coax1`, `coax2`, `opt1`, `opt2`, `aux`, `tuner`, `phono`, `usb` (front USB), `bluetooth`, `bal_xlr`, `pc_usb`. Names are cleaned for HomeKit (`PC-USB` becomes `PC USB`).

```json
{
  "platform": "Rotel",
  "name": "Rotel",
  "host": "192.168.1.50",
  "maxVolume": 40,
  "inputs": [
    { "source": "opt1", "name": "TV" },
    { "source": "usb", "name": "Streamer" },
    { "source": "phono", "name": "Turntable" }
  ]
}
```

## Protocol

The plugin keeps one TCP connection to port 9590 open and uses the [V2.0 command list](https://www.rotel.com/sites/default/files/product/rs232/RC1572MKII%20Protocol.pdf) (software 2.65 and newer): commands end with `!`, queries with `?` and replies with `$`, with no line break. On connecting it sends `rs232_update_on!` so the amplifier reports every change, including those made with the remote or the knob, and asks for power, input, volume and mute. It reconnects by itself if the amplifier is switched off at the mains or the network drops; the accessory shows "No Response" in Home meanwhile.

Software older than 2.65 uses the V1.0 commands and `!`-terminated replies, which this plugin does not support.

## Develop

```
npm install
npm run build
npm test
```

Needs Node 20, 22 or 24.

## Releasing

Every release is made by pushing to `main`; there is nothing to click on GitHub.

1. Add an entry for the new version to the top of `CHANGELOG.md`.
2. Bump the version without tagging: `npm version patch --no-git-tag-version` (or `minor` / `major`).
3. Commit and push to `main`.

The **Publish to npm** workflow notices the new version, builds and tests, publishes to npm, then tags the commit `vX.Y.Z` and creates the GitHub release with the changelog entry as its notes. A version that is already tagged is skipped, and CI fails if the changelog has no entry for the `package.json` version. If npm only allows staged publishing, approve the staged version on npmjs.com.

The workflow uses npm trusted publishing, so no npm token is stored in the repository. Setup (once, on npmjs.com): the package's Settings, Trusted Publisher, GitHub Actions, organisation `SmartDoIT`, repository `homebridge-rotel`, workflow `release.yml`. The very first version has to be published by hand, because the setting only exists once the package does; afterwards run the workflow from the Actions tab to create its tag and release.

## License

MIT

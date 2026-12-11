import type {
  API,
  CharacteristicValue,
  DynamicPlatformPlugin,
  Logging,
  PlatformAccessory,
  PlatformConfig,
  Service,
} from 'homebridge';
import { homeName } from './names';
import {
  DEVICE_MAX_VOLUME,
  RotelClient,
  SOURCES,
  deviceToPercent,
  findSource,
  percentToDevice,
} from './rotel';

export const PLUGIN_NAME = 'homebridge-rotel';
export const PLATFORM_NAME = 'Rotel';
const ACCESSORY_ID = 'rotel-rc-1572mkii';
const INPUT_PREFIX = 'input:';
const VOLUME_SUBTYPE = 'volume';
/** Sliding the volume in Home sends many values; only the last one is sent to the amplifier. */
const VOLUME_DEBOUNCE_MS = 100;

interface InputConfig {
  source?: string;
  name?: string;
}

export interface Input {
  source: string;
  name: string;
}

/** The inputs to show: the configured ones, or all of the amplifier's inputs. */
export function resolveInputs(configured: InputConfig[] | undefined): Input[] {
  const inputs: Input[] = [];
  for (const entry of configured ?? []) {
    const info = entry.source ? findSource(entry.source) : undefined;
    if (info && !inputs.some((i) => i.source === info.id)) {
      inputs.push({ source: info.id, name: homeName(entry.name?.trim() || info.name) });
    }
  }
  return inputs.length > 0 ? inputs : SOURCES.map((s) => ({ source: s.id, name: homeName(s.name) }));
}

export function resolveMaxVolume(value: unknown): number {
  const n = Number(value ?? 40);
  return Number.isFinite(n) ? Math.max(1, Math.min(DEVICE_MAX_VOLUME, Math.round(n))) : 40;
}

/**
 * One HomeKit accessory for the amplifier: a Television service (power and input selection)
 * with a speaker (mute, volume), and optionally a "Volume" light whose brightness is a volume
 * slider that works with Siri ("set the volume to 30 percent").
 */
export class RotelPlatform implements DynamicPlatformPlugin {
  private readonly client: RotelClient;
  private readonly inputs: Input[];
  private readonly maxVolume: number;
  private accessory?: PlatformAccessory;
  private tv?: Service;
  private speaker?: Service;
  private volumeLight?: Service;
  private volumeTimer?: NodeJS.Timeout;
  /** Last input shown, so the Home app keeps a valid selection while the amplifier is in standby. */
  private lastInput = 0;

  constructor(
    private readonly log: Logging,
    private readonly config: PlatformConfig,
    private readonly api: API,
  ) {
    this.inputs = resolveInputs(config.inputs as InputConfig[] | undefined);
    this.maxVolume = resolveMaxVolume(config.maxVolume);
    this.client = new RotelClient({
      host: String(config.host ?? ''),
      port: Number(config.port ?? 9590),
      pollMs: Math.max(5, Number(config.pollSeconds ?? 30)) * 1000,
      log: log,
    });
    if (!config.host) {
      log.error('No host configured: set the IP address or name of the Rotel in the plugin settings');
      return;
    }
    api.on('didFinishLaunching', () => this.start());
    api.on('shutdown', () => {
      clearTimeout(this.volumeTimer);
      this.client.stop();
    });
  }

  configureAccessory(accessory: PlatformAccessory): void {
    if (accessory.UUID === this.api.hap.uuid.generate(`${PLUGIN_NAME}:${ACCESSORY_ID}`)) {
      this.accessory = accessory;
    } else {
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
    }
  }

  private start(): void {
    const { hap } = this.api;
    const name = homeName(String(this.config.name ?? 'Rotel'));

    if (!this.accessory) {
      this.accessory = new this.api.platformAccessory(
        name,
        hap.uuid.generate(`${PLUGIN_NAME}:${ACCESSORY_ID}`),
        hap.Categories.AUDIO_RECEIVER,
      );
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [this.accessory]);
    }
    const accessory = this.accessory;
    accessory.displayName = name;
    accessory
      .getService(hap.Service.AccessoryInformation)!
      .setCharacteristic(hap.Characteristic.Manufacturer, 'Rotel')
      .setCharacteristic(hap.Characteristic.Model, 'RC-1572MKII')
      .setCharacteristic(hap.Characteristic.SerialNumber, ACCESSORY_ID);

    this.setupTelevision(accessory, name);
    this.setupVolumeLight(accessory);

    this.client.on('state', () => this.publish());
    this.client.on('connected', () => this.log.debug('Waiting for the amplifier state'));
    this.client.start();
  }

  private setupTelevision(accessory: PlatformAccessory, name: string): void {
    const { Service, Characteristic } = this.api.hap;

    const tv =
      accessory.getServiceById(Service.Television, 'tv') ??
      accessory.addService(Service.Television, name, 'tv');
    this.tv = tv;
    tv.setCharacteristic(Characteristic.ConfiguredName, name);
    tv.setCharacteristic(
      Characteristic.SleepDiscoveryMode,
      Characteristic.SleepDiscoveryMode.ALWAYS_DISCOVERABLE,
    );

    tv.getCharacteristic(Characteristic.Active)
      .onGet(() => this.read(() => (this.client.state.power === 'on' ? 1 : 0)))
      .onSet((value) => this.write(() => this.client.setPower(value === Characteristic.Active.ACTIVE)));

    tv.getCharacteristic(Characteristic.ActiveIdentifier)
      .onGet(() => this.read(() => this.currentInput()))
      .onSet((value) =>
        this.write(() => {
          const input = this.inputs[Number(value) - 1];
          if (input) {
            this.lastInput = Number(value);
            this.client.setSource(input.source);
          }
        }),
      );

    // The remote in Control Center: arrows and friends have no meaning for a preamp.
    tv.getCharacteristic(Characteristic.RemoteKey).onSet(() => undefined);

    // Inputs are rebuilt on every start so that config changes apply to a cached accessory.
    for (const old of accessory.services.filter((s) => s.subtype?.startsWith(INPUT_PREFIX))) {
      tv.removeLinkedService(old);
      accessory.removeService(old);
    }
    this.inputs.forEach((input, index) => {
      const service = accessory.addService(
        Service.InputSource,
        input.name,
        `${INPUT_PREFIX}${input.source}`,
      );
      service
        .setCharacteristic(Characteristic.Identifier, index + 1)
        .setCharacteristic(Characteristic.ConfiguredName, input.name)
        .setCharacteristic(Characteristic.IsConfigured, Characteristic.IsConfigured.CONFIGURED)
        .setCharacteristic(Characteristic.InputSourceType, Characteristic.InputSourceType.OTHER)
        .setCharacteristic(
          Characteristic.CurrentVisibilityState,
          Characteristic.CurrentVisibilityState.SHOWN,
        );
      tv.addLinkedService(service);
    });

    const speaker =
      accessory.getServiceById(Service.TelevisionSpeaker, 'speaker') ??
      accessory.addService(Service.TelevisionSpeaker, `${name} speaker`, 'speaker');
    this.speaker = speaker;
    speaker
      .setCharacteristic(Characteristic.Active, Characteristic.Active.ACTIVE)
      .setCharacteristic(Characteristic.VolumeControlType, Characteristic.VolumeControlType.ABSOLUTE);
    speaker.getCharacteristic(Characteristic.Mute)
      .onGet(() => this.read(() => this.client.state.mute === true))
      .onSet((value) => this.write(() => this.client.setMute(Boolean(value))));
    speaker.getCharacteristic(Characteristic.Volume)
      .onGet(() => this.read(() => this.volumePercent()))
      .onSet((value) => this.write(() => this.setVolumeSoon(Number(value))));
    // Volume up / down from the iPhone's hardware buttons while the remote is open.
    speaker.getCharacteristic(Characteristic.VolumeSelector).onSet((value) =>
      this.write(() => {
        const step = value === Characteristic.VolumeSelector.INCREMENT ? 1 : -1;
        const next = Math.max(0, Math.min(this.maxVolume, (this.client.state.volume ?? 0) + step));
        this.client.setVolume(next);
        this.publish();
      }),
    );
    tv.addLinkedService(speaker);
  }

  private setupVolumeLight(accessory: PlatformAccessory): void {
    const { Service, Characteristic } = this.api.hap;
    const existing = accessory.getServiceById(Service.Lightbulb, VOLUME_SUBTYPE);
    if (this.config.volumeSlider === false) {
      if (existing) {
        accessory.removeService(existing);
      }
      return;
    }
    const label = homeName(String(this.config.volumeName ?? 'Volume'));
    const light = existing ?? accessory.addService(Service.Lightbulb, label, VOLUME_SUBTYPE);
    this.volumeLight = light;
    light.addOptionalCharacteristic(Characteristic.ConfiguredName);
    light.setCharacteristic(Characteristic.ConfiguredName, label);
    // "On" means not muted, so switching it off mutes and switching it on (which Home also does
    // when the slider is moved) unmutes.
    light.getCharacteristic(Characteristic.On)
      .onGet(() => this.read(() => this.client.state.mute !== true))
      .onSet((value) => this.write(() => this.client.setMute(!value)));
    light.getCharacteristic(Characteristic.Brightness)
      .onGet(() => this.read(() => this.volumePercent()))
      .onSet((value) => this.write(() => this.setVolumeSoon(Number(value))));
  }

  /** Pushes the current amplifier state to HomeKit. */
  private publish(): void {
    const { Characteristic } = this.api.hap;
    const state = this.client.state;
    if (state.power !== undefined) {
      this.tv?.updateCharacteristic(Characteristic.Active, state.power === 'on' ? 1 : 0);
    }
    const input = this.currentInput();
    this.tv?.updateCharacteristic(Characteristic.ActiveIdentifier, input);
    const percent = this.volumePercent();
    this.speaker?.updateCharacteristic(Characteristic.Mute, state.mute === true);
    this.speaker?.updateCharacteristic(Characteristic.Volume, percent);
    this.volumeLight?.updateCharacteristic(Characteristic.On, state.mute !== true);
    this.volumeLight?.updateCharacteristic(Characteristic.Brightness, percent);
  }

  private currentInput(): number {
    const index = this.inputs.findIndex((i) => i.source === this.client.state.source);
    if (index >= 0) {
      this.lastInput = index + 1;
    }
    return this.lastInput || 1;
  }

  private volumePercent(): number {
    return deviceToPercent(this.client.state.volume ?? 0, this.maxVolume);
  }

  private setVolumeSoon(percent: number): void {
    if (!this.client.connected) {
      throw new Error('Not connected to the Rotel');
    }
    const level = percentToDevice(percent, this.maxVolume);
    this.client.state.volume = level;
    clearTimeout(this.volumeTimer);
    this.volumeTimer = setTimeout(() => {
      try {
        this.client.setVolume(level);
      } catch (err) {
        this.log.warn((err as Error).message);
      }
    }, VOLUME_DEBOUNCE_MS);
  }

  /** Reads from the cached state; "No Response" in Home while the amplifier is unreachable. */
  private read<T extends CharacteristicValue>(get: () => T): T {
    if (!this.client.connected) {
      throw new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
    return get();
  }

  private write(action: () => void): void {
    try {
      action();
    } catch (err) {
      this.log.warn((err as Error).message);
      throw new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
  }
}

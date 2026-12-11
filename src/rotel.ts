import * as net from 'node:net';
import { EventEmitter } from 'node:events';

/** Highest volume step of the RC-1572MKII (the protocol accepts 01 - 96). */
export const DEVICE_MAX_VOLUME = 96;

export interface SourceInfo {
  /** The name the amplifier uses in its feedback (`source=<id>$`) and that the config uses. */
  id: string;
  /** The command that selects it (without the trailing "!"). */
  command: string;
  /** Default name in the Home app. */
  name: string;
}

/** Inputs of the RC-1572MKII, protocol V2.0. */
export const SOURCES: readonly SourceInfo[] = [
  { id: 'cd', command: 'cd', name: 'CD' },
  { id: 'coax1', command: 'coax1', name: 'Coax 1' },
  { id: 'coax2', command: 'coax2', name: 'Coax 2' },
  { id: 'opt1', command: 'opt1', name: 'Optical 1' },
  { id: 'opt2', command: 'opt2', name: 'Optical 2' },
  { id: 'aux', command: 'aux', name: 'Aux' },
  { id: 'tuner', command: 'tuner', name: 'Tuner' },
  { id: 'phono', command: 'phono', name: 'Phono' },
  { id: 'usb', command: 'usb', name: 'USB' },
  { id: 'bluetooth', command: 'bluetooth', name: 'Bluetooth' },
  { id: 'bal_xlr', command: 'bal_xlr', name: 'XLR' },
  { id: 'pc_usb', command: 'pcusb', name: 'PC USB' },
];

export function findSource(id: string): SourceInfo | undefined {
  const key = id.trim().toLowerCase().replace(/^pcusb$/, 'pc_usb');
  return SOURCES.find((s) => s.id === key);
}

export interface RotelState {
  power?: 'on' | 'standby';
  /** Device volume, 0 - 96. */
  volume?: number;
  mute?: boolean;
  /** A `SourceInfo.id`. */
  source?: string;
  version?: string;
}

export interface Message {
  key: string;
  value: string;
}

/**
 * Splits a stream of amplifier output into `key=value` messages. Every message ends with "$"
 * (protocol V2.0); whatever follows the last "$" is returned as `rest` to be completed by the
 * next chunk.
 */
export function parseFeedback(buffer: string): { messages: Message[]; rest: string } {
  const parts = buffer.split('$');
  const rest = parts.pop() ?? '';
  const messages: Message[] = [];
  for (const part of parts) {
    const text = part.trim();
    const i = text.indexOf('=');
    if (i > 0) {
      messages.push({ key: text.slice(0, i).trim().toLowerCase(), value: text.slice(i + 1).trim() });
    }
  }
  return { messages, rest };
}

/** Applies one message to the state. Returns true if the state changed. */
export function applyMessage(state: RotelState, { key, value }: Message): boolean {
  const v = value.toLowerCase();
  switch (key) {
    case 'power':
      if (v === 'on' || v === 'standby') {
        return set(state, 'power', v);
      }
      return false;
    case 'volume': {
      if (!/^\d+$/.test(v)) {
        return false;
      }
      return set(state, 'volume', Math.min(DEVICE_MAX_VOLUME, parseInt(v, 10)));
    }
    case 'mute':
      if (v === 'on' || v === 'off') {
        return set(state, 'mute', v === 'on');
      }
      return false;
    case 'source': {
      const source = findSource(v);
      return source ? set(state, 'source', source.id) : false;
    }
    case 'version':
      return set(state, 'version', value);
    default:
      return false;
  }
}

function set<K extends keyof RotelState>(state: RotelState, key: K, value: RotelState[K]): boolean {
  if (state[key] === value) {
    return false;
  }
  state[key] = value;
  return true;
}

export interface RotelLogger {
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
}

export interface RotelOptions {
  host: string;
  port?: number;
  /** How often the amplifier is asked for its state, as a safety net next to its own updates. */
  pollMs?: number;
  reconnectMs?: number;
  log?: RotelLogger;
}

/**
 * Keeps one TCP connection to the amplifier (port 9590) open, switches on its automatic status
 * updates and mirrors the reported state. Emits `state` whenever the state changed,
 * `connected` and `disconnected`.
 */
export class RotelClient extends EventEmitter {
  readonly state: RotelState = {};
  private readonly host: string;
  private readonly port: number;
  private readonly pollMs: number;
  private readonly reconnectMs: number;
  private readonly log?: RotelLogger;
  private socket?: net.Socket;
  private buffer = '';
  private up = false;
  private stopped = true;
  private lastRx = 0;
  private lastError = '';
  private reconnectTimer?: NodeJS.Timeout;
  private pollTimer?: NodeJS.Timeout;

  constructor(options: RotelOptions) {
    super();
    this.host = options.host;
    this.port = options.port ?? 9590;
    this.pollMs = options.pollMs ?? 30_000;
    this.reconnectMs = options.reconnectMs ?? 5_000;
    this.log = options.log;
  }

  get connected(): boolean {
    return this.up;
  }

  start(): void {
    if (!this.stopped) {
      return;
    }
    this.stopped = false;
    this.connect();
    this.pollTimer = setInterval(() => this.poll(), this.pollMs);
    this.pollTimer.unref();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    clearInterval(this.pollTimer);
    this.socket?.destroy();
  }

  /** Asks the amplifier for everything this plugin shows. */
  refresh(): void {
    for (const query of ['power?', 'source?', 'volume?', 'mute?']) {
      this.write(query);
    }
  }

  setPower(on: boolean): void {
    this.write(on ? 'power_on!' : 'power_off!');
    this.state.power = on ? 'on' : 'standby';
  }

  /** Sets the device volume (0 - 96). */
  setVolume(level: number): void {
    const n = Math.max(0, Math.min(DEVICE_MAX_VOLUME, Math.round(level)));
    this.write(n === 0 ? 'vol_min!' : `vol_${String(n).padStart(2, '0')}!`);
    this.state.volume = n;
  }

  setMute(mute: boolean): void {
    this.write(mute ? 'mute_on!' : 'mute_off!');
    this.state.mute = mute;
  }

  setSource(id: string): void {
    const source = findSource(id);
    if (!source) {
      throw new Error(`Unknown input "${id}"`);
    }
    this.write(`${source.command}!`);
    this.state.source = source.id;
  }

  /** Sends one raw command or query; throws if there is no connection. */
  write(command: string): void {
    if (!this.socket || !this.up) {
      throw new Error(`Not connected to the Rotel at ${this.host}:${this.port}`);
    }
    this.log?.debug(`-> ${command}`);
    this.socket.write(command);
  }

  private connect(): void {
    if (this.stopped) {
      return;
    }
    const socket = net.createConnection({ host: this.host, port: this.port });
    this.socket = socket;
    socket.setKeepAlive(true, 10_000);
    socket.setNoDelay(true);
    socket.setTimeout(10_000, () => socket.destroy(new Error('Connection timed out')));

    socket.on('connect', () => {
      socket.setTimeout(0);
      this.up = true;
      this.buffer = '';
      this.lastRx = Date.now();
      this.lastError = '';
      this.log?.info(`Connected to the Rotel at ${this.host}:${this.port}`);
      this.emit('connected');
      try {
        this.write('rs232_update_on!');
        this.write('version?');
        this.refresh();
      } catch {
        // The socket closed right away; the close handler reconnects.
      }
    });

    socket.on('data', (chunk) => {
      this.lastRx = Date.now();
      this.buffer += chunk.toString('latin1');
      const { messages, rest } = parseFeedback(this.buffer);
      this.buffer = rest.length > 4096 ? '' : rest;
      let changed = false;
      for (const message of messages) {
        this.log?.debug(`<- ${message.key}=${message.value}`);
        changed = applyMessage(this.state, message) || changed;
      }
      if (changed) {
        this.emit('state', this.state);
      }
    });

    socket.on('error', (err) => {
      if (err.message !== this.lastError) {
        this.lastError = err.message;
        this.log?.warn(`Rotel connection problem: ${err.message}`);
      }
    });

    socket.on('close', () => {
      if (this.socket !== socket) {
        return;
      }
      this.socket = undefined;
      if (this.up) {
        this.up = false;
        this.log?.warn('Lost the connection to the Rotel, reconnecting');
        this.emit('disconnected');
      }
      if (!this.stopped) {
        this.reconnectTimer = setTimeout(() => this.connect(), this.reconnectMs);
      }
    });
  }

  private poll(): void {
    if (!this.up) {
      return;
    }
    // The amplifier answers every query, so silence for several polls means a dead connection
    // (for example after it lost power) that TCP has not noticed yet.
    if (Date.now() - this.lastRx > this.pollMs * 3) {
      this.socket?.destroy(new Error('No answer from the Rotel'));
      return;
    }
    try {
      this.refresh();
    } catch {
      // Reconnect is handled by the close handler.
    }
  }
}

/** HomeKit volume (0 - 100 %) to device volume, where 100 % is `maxVolume`. */
export function percentToDevice(percent: number, maxVolume: number): number {
  const max = Math.max(1, Math.min(DEVICE_MAX_VOLUME, maxVolume));
  return Math.max(0, Math.min(max, Math.round((percent / 100) * max)));
}

/** Device volume to HomeKit volume (0 - 100 %); anything above `maxVolume` shows as 100 %. */
export function deviceToPercent(level: number, maxVolume: number): number {
  const max = Math.max(1, Math.min(DEVICE_MAX_VOLUME, maxVolume));
  return Math.max(0, Math.min(100, Math.round((level / max) * 100)));
}

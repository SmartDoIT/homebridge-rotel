import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as net from 'node:net';
import {
  RotelClient,
  applyMessage,
  deviceToPercent,
  findSource,
  parseFeedback,
  percentToDevice,
  RotelState,
} from '../rotel';

test('parseFeedback splits on $ and keeps an incomplete tail', () => {
  const out = parseFeedback('power=on$volume=40$sour');
  assert.deepEqual(out.messages, [
    { key: 'power', value: 'on' },
    { key: 'volume', value: '40' },
  ]);
  assert.equal(out.rest, 'sour');
  const next = parseFeedback(out.rest + 'ce=usb$');
  assert.deepEqual(next.messages, [{ key: 'source', value: 'usb' }]);
  assert.equal(next.rest, '');
});

test('parseFeedback tolerates whitespace and values containing =', () => {
  const out = parseFeedback('\r\nipaddress =192.168.1.5$discover=ip=1.2.3.4 port=9596$junk$');
  assert.deepEqual(out.messages, [
    { key: 'ipaddress', value: '192.168.1.5' },
    { key: 'discover', value: 'ip=1.2.3.4 port=9596' },
  ]);
});

test('applyMessage tracks power, volume, mute and source', () => {
  const state: RotelState = {};
  assert.equal(applyMessage(state, { key: 'power', value: 'standby' }), true);
  assert.equal(applyMessage(state, { key: 'power', value: 'standby' }), false);
  applyMessage(state, { key: 'volume', value: '07' });
  applyMessage(state, { key: 'mute', value: 'on' });
  applyMessage(state, { key: 'source', value: 'pc_usb' });
  assert.deepEqual(state, { power: 'standby', volume: 7, mute: true, source: 'pc_usb' });
  assert.equal(applyMessage(state, { key: 'power', value: 'on/standby' }), false);
  assert.equal(applyMessage(state, { key: 'source', value: 'nonsense' }), false);
  assert.equal(applyMessage(state, { key: 'freq', value: '48' }), false);
});

test('findSource knows the pcusb command name', () => {
  assert.equal(findSource('pcusb')?.id, 'pc_usb');
  assert.equal(findSource('pc_usb')?.command, 'pcusb');
  assert.equal(findSource('hdmi'), undefined);
});

test('volume maps between HomeKit percent and the capped device range', () => {
  assert.equal(percentToDevice(100, 40), 40);
  assert.equal(percentToDevice(50, 40), 20);
  assert.equal(percentToDevice(0, 40), 0);
  assert.equal(percentToDevice(100, 500), 96);
  assert.equal(deviceToPercent(20, 40), 50);
  assert.equal(deviceToPercent(60, 40), 100);
});

/** A fake amplifier: records what it receives and answers like the real one. */
function fakeAmp(): Promise<{ server: net.Server; port: number; received: string[]; socket: () => net.Socket }> {
  return new Promise((resolve) => {
    const received: string[] = [];
    let current!: net.Socket;
    const server = net.createServer((socket) => {
      current = socket;
      socket.on('data', (d) => {
        for (const cmd of d.toString().match(/[^!?]+[!?]/g) ?? []) {
          received.push(cmd);
          if (cmd === 'power?') socket.write('power=on$');
          if (cmd === 'volume?') {
            socket.write('volume=2');
            setTimeout(() => socket.write('4$'), 20);
          }
          if (cmd === 'source?') socket.write('source=opt1$');
        }
      });
    });
    server.listen(0, '127.0.0.1', () =>
      resolve({ server, port: (server.address() as net.AddressInfo).port, received, socket: () => current }),
    );
  });
}

const until = async (cond: () => boolean) => {
  for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(cond(), 'condition not met in time');
};

test('RotelClient handshakes, mirrors state and formats commands', async () => {
  const amp = await fakeAmp();
  const client = new RotelClient({ host: '127.0.0.1', port: amp.port, reconnectMs: 50 });
  client.start();
  try {
    await until(() => client.state.volume === 24);
    assert.equal(client.state.power, 'on');
    assert.equal(client.state.volume, 24); // "volume=2" and "4$" arrive in two chunks
    assert.equal(amp.received[0], 'rs232_update_on!');
    assert.ok(amp.received.includes('version?'));

    client.setVolume(7);
    client.setVolume(0);
    client.setVolume(500);
    client.setMute(true);
    client.setPower(false);
    client.setSource('pc_usb');
    await until(() => amp.received.includes('pcusb!'));
    assert.deepEqual(amp.received.slice(-6), ['vol_07!', 'vol_min!', 'vol_96!', 'mute_on!', 'power_off!', 'pcusb!']);

    // Unsolicited updates (rs232_update_on) change the state and are announced.
    let events = 0;
    client.on('state', () => events++);
    amp.socket().write('volume=31$mute=off$');
    await until(() => client.state.volume === 31);
    assert.equal(client.state.mute, false);
    assert.equal(events, 1);
  } finally {
    client.stop();
    amp.server.close();
  }
});

test('RotelClient reconnects and refuses commands while disconnected', async () => {
  const amp = await fakeAmp();
  const client = new RotelClient({ host: '127.0.0.1', port: amp.port, reconnectMs: 50 });
  assert.throws(() => client.setPower(true), /Not connected/);
  client.start();
  try {
    await until(() => client.connected);
    amp.socket().destroy();
    await until(() => !client.connected);
    await until(() => client.connected);
    assert.equal(amp.received.filter((c) => c === 'rs232_update_on!').length, 2);
  } finally {
    client.stop();
    amp.server.close();
  }
});

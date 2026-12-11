import { test } from 'node:test';
import assert from 'node:assert/strict';
import { homeName } from '../names';
import { resolveInputs, resolveMaxVolume } from '../platform';

test('homeName cleans names for HomeKit', () => {
  assert.equal(homeName('PC-USB'), 'PC USB');
  assert.equal(homeName("Vladimir's CD"), "Vladimir's CD");
  assert.equal(homeName('--'), 'Rotel');
});

test('resolveInputs uses configured names and skips bad or duplicate entries', () => {
  const inputs = resolveInputs([
    { source: 'opt1', name: 'TV' },
    { source: 'pcusb', name: '' },
    { source: 'opt1', name: 'again' },
    { source: 'hdmi', name: 'nope' },
    { name: 'no source' },
  ]);
  assert.deepEqual(inputs, [
    { source: 'opt1', name: 'TV' },
    { source: 'pc_usb', name: 'PC USB' },
  ]);
});

test('resolveInputs defaults to every input', () => {
  assert.equal(resolveInputs(undefined).length, 12);
  assert.equal(resolveInputs([]).length, 12);
});

test('resolveMaxVolume defaults to 40 and stays within 1 - 96', () => {
  assert.equal(resolveMaxVolume(undefined), 40);
  assert.equal(resolveMaxVolume(55), 55);
  assert.equal(resolveMaxVolume(0), 1);
  assert.equal(resolveMaxVolume(200), 96);
  assert.equal(resolveMaxVolume('abc'), 40);
});

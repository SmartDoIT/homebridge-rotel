import type { API } from 'homebridge';
import { PLATFORM_NAME, RotelPlatform } from './platform';

export default (api: API): void => {
  api.registerPlatform(PLATFORM_NAME, RotelPlatform);
};

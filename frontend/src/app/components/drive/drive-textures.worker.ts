import { streetTextures } from './drive-textures';
import type { TimeOfDay } from '../../services/city-drive.util';

self.onmessage = ({data: hour}: MessageEvent<TimeOfDay>) => {
  const images = streetTextures(hour);
  self.postMessage({hour, images}, {transfer: images.map(([, image]) => image.data.buffer)});
};

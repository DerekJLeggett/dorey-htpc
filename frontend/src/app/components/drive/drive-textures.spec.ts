import { describe, expect, it } from 'vitest';
import { GROUND_TEXTURE, ROAD_SURFACE } from '../../services/city-drive.util';
import { streetTextures } from './drive-textures';

describe('street lighting textures', () => {
  it('keeps atlas dimensions stable and transfers each buffer independently', () => {
    const palettes = (['day', 'dusk', 'night'] as const).map(streetTextures);
    const layout = palettes[0].map(([id, image]) => [id, image.width, image.height]);
    for (const images of palettes) {
      expect(images.map(([id, image]) => [id, image.width, image.height])).toEqual(layout);
      expect(new Set(images.map(([id]) => id)).size).toBe(images.length);
      const transfer = images.map(([, image]) => image.data.buffer);
      const received = structuredClone(images, {transfer});
      for (const [, image] of received) {
        expect(image.data.length).toBe(image.width * image.height * 4);
      }
      expect(transfer.every(buffer => buffer.byteLength === 0)).toBe(true);
    }
  });

  it('changes the road and every phase of the water at dusk', () => {
    const day = new Map(streetTextures('day'));
    const dusk = new Map(streetTextures('dusk'));
    for (const id of [ROAD_SURFACE.asphalt.image, ...GROUND_TEXTURE.water]) {
      const pixels = day.get(id)!.data;
      const tinted = dusk.get(id)!.data;
      expect(pixels.some((value, i) => value !== tinted[i])).toBe(true);
    }
  });
});

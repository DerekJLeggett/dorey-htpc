import { imageKindOf, imageDataUrl } from './image-payload.util';

const toB64 = (bytes: number[]) => Buffer.from(urlescape(bytes)).toString('base64');
function urlescape(bytes: number[]): Uint8Array {
  return new Uint8Array(bytes);
}

const JPEG = [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x44, 0x4a, 0x56, 0x01, 0x02];
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02];

describe('image-payload.util', () => {
  describe('imageKindOf', () => {
    it('detects jpeg', () => {
      expect(imageKindOf(toB64(JPEG))).toBe('jpeg');
    });

    it('detects png', () => {
      expect(imageKindOf(toB64(PNG))).toBe('png');
    });

    it('detects gif', () => {
      expect(imageKindOf(toB64([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 2]))).toBe('gif');
    });

    it('detects webp', () => {
      const riff = [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 1];
      expect(imageKindOf(toB64(riff))).toBe('webp');
    });

    it('rejects the SD MAX_IMAGE_DOWNLOADS envelope saved as .jpg', () => {
      const envelope = Buffer.from(
        '{"response":"MAX_IMAGE_DOWNLOADS","code":5002,"message":"Access to account via JSON has been disabled"}',
      ).toString('base64');
      expect(imageKindOf(envelope)).toBeNull();
    });

    it('rejects junk and empty payloads', () => {
      expect(imageKindOf('')).toBeNull();
      expect(imageKindOf(null)).toBeNull();
      expect(imageKindOf(Buffer.from('<html>502</html>').toString('base64'))).toBeNull();
      expect(imageKindOf('!!!not base64!!!')).toBeNull();
    });
  });

  describe('imageDataUrl', () => {
    it('builds the data URL from the detected magic, not the given mime', () => {
      const url = imageDataUrl('application/json', toB64(JPEG));
      expect(url).toBe(`data:image/jpeg;base64,${toB64(JPEG)}`);
    });

    it('returns empty string for corrupt payloads (no broken <img>)', () => {
      const envelope = Buffer.from('{"response":"MAX_IMAGE_DOWNLOADS"}').toString('base64');
      expect(imageDataUrl('image/jpeg', envelope)).toBe('');
      expect(imageDataUrl('image/jpeg', '')).toBe('');
      expect(imageDataUrl('image/jpeg', undefined)).toBe('');
    });
  });
});

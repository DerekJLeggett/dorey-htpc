import { describe, expect, it } from 'vitest';
import {
  IDENTITY_MAT4,
  InstanceBatch,
  ZERO_SHADE,
  cameraRelativeModel,
  instancingApi,
} from './drive-instancing';

/** A view with rotation on the axes and a translation, stored as 3 rows of 4. */
const VIEW = new Float32Array([
  1, 0, 0, 100,
  0, 1, 0, 200,
  0, 0, 1, 300,
]);

function translation(x: number, y: number, z: number): Float32Array {
  const out = new Float32Array(16);
  out.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]);
  return out;
}

describe('instancing helpers', () => {
  it('moves a model matrix into the camera frame and leaves it alone without a view', () => {
    const model = translation(5, 6, 7);
    const relative = cameraRelativeModel(model, VIEW);
    // Rotation is identity, so only the view translation is added.
    expect(relative[12]).toBeCloseTo(105);
    expect(relative[13]).toBeCloseTo(206);
    expect(relative[14]).toBeCloseTo(307);
    expect(relative[15]).toBe(1);
    expect(cameraRelativeModel(model, null)).toEqual(model);
  });

  it('packs one instance as three vec4 columns plus tint and shade', () => {
    const batch = new InstanceBatch();
    batch.push(translation(5, 6, 7), VIEW, [0.25, 0.5, 0.75], [0.1, 0.2, 0.3, 0.4]);
    expect(batch.count).toBe(1);
    const m = batch.matrixData();
    expect(m.length).toBe(12);
    // Column 0 + tx, column 1 + ty, column 2 + tz.
    expect(Array.from(m.slice(0, 4))).toEqual([1, 0, 0, 105]);
    expect(Array.from(m.slice(4, 8))).toEqual([0, 1, 0, 206]);
    expect(Array.from(m.slice(8, 12))).toEqual([0, 0, 1, 307]);
    expect(Array.from(batch.colorData())).toEqual([0.25, 0.5, 0.75]);
    const shade = batch.shadeData();
    [0.1, 0.2, 0.3, 0.4].forEach((value, index) =>
      expect(shade[index]).toBeCloseTo(value),);
  });

  it('grows past its first capacity and resets without losing old rows', () => {
    const batch = new InstanceBatch();
    for (let index = 0; index < 80; index += 1) {
      batch.push(translation(index, 0, 0), null, [1, 1, 1], ZERO_SHADE);
    }
    expect(batch.count).toBe(80);
    expect(batch.matrixData().length).toBe(80 * 12);
    expect(batch.matrixData()[79 * 12 + 3]).toBeCloseTo(79);
    batch.reset();
    expect(batch.count).toBe(0);
    expect(batch.matrixData().length).toBe(0);
  });

  it('uses WebGL2 core calls or the WebGL1 extension, and reports none otherwise', () => {
    const calls: string[] = [];
    const core = {
      vertexAttribDivisor: (index: number, divisor: number) =>
        calls.push(`core:${index}:${divisor}`),
      drawElementsInstanced: () => calls.push('core-draw'),
    } as unknown as WebGL2RenderingContext;
    const api = instancingApi(core);
    expect(api).not.toBeNull();
    api!.vertexAttribDivisor(3, 1);
    api!.drawElementsInstanced(4, 6, 5123, 0, 2);
    expect(calls).toEqual(['core:3:1', 'core-draw']);

    const legacy = {
      getExtension: (name: string) =>
        name === 'ANGLE_instanced_arrays'
          ? {
              vertexAttribDivisorANGLE: (index: number, divisor: number) =>
                calls.push(`ext:${index}:${divisor}`),
              drawElementsInstancedANGLE: () => calls.push('ext-draw'),
            }
          : null,
    } as unknown as WebGLRenderingContext;
    const extApi = instancingApi(legacy);
    expect(extApi).not.toBeNull();
    extApi!.vertexAttribDivisor(4, 1);
    extApi!.drawElementsInstanced(4, 6, 5123, 0, 3);
    expect(calls).toContain('ext:4:1');
    expect(calls).toContain('ext-draw');

    const none = { getExtension: () => null } as unknown as WebGLRenderingContext;
    expect(instancingApi(none)).toBeNull();
  });

  it('keeps an identity model matrix for the shader uniform', () => {
    expect(Array.from(IDENTITY_MAT4)).toEqual([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  });
});

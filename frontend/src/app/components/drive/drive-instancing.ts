/**
 * Instancing for the drive page's 3D layer.
 *
 * The layer used to draw each repeated thing (every traffic car, every hydrant,
 * every paint ghost) with one `drawElements` call and a fresh uniform matrix.
 * Instancing keeps the same meshes and shaders and sends one mesh draw for a
 * whole group, with the per-object transform, tint and building shade attached
 * as vertex attributes.
 *
 * WebGL2 has instancing in core. WebGL1 reaches it through
 * `ANGLE_instanced_arrays`. A context without either returns `null`, and the
 * caller keeps the one-draw-per-object path.
 */
import type { Mat4 } from '../world-view/aircraft-model';

export type Rgb3 = readonly [number, number, number];
export type Shade4 = readonly [number, number, number, number];

/** No building shade: the shader leaves the car fully in the sun. */
export const ZERO_SHADE: Shade4 = [0, 0, 0, 0];

/** Identity model matrix, used while per-instance matrices are in charge. */
export const IDENTITY_MAT4: Float32Array = new Float32Array([
  1, 0, 0, 0,
  0, 1, 0, 0,
  0, 0, 1, 0,
  0, 0, 0, 1,
]);

export interface InstancingApi {
  vertexAttribDivisor(index: number, divisor: number): void;
  drawElementsInstanced(
    mode: number,
    count: number,
    type: number,
    offset: number,
    instances: number,
  ): void;
}

/**
 * The context's own instancing calls, or `null` when it has none.
 *
 * WebGL2 is detected by the methods themselves rather than by `instanceof`,
 * because a test double and an older browser wrapper both answer to the same
 * two calls, and a missing extension is a normal state rather than an error.
 */
export function instancingApi(
  gl: WebGLRenderingContext | WebGL2RenderingContext,
): InstancingApi | null {
  try {
    const core = gl as unknown as Partial<WebGL2RenderingContext>;
    if (
      typeof core.drawElementsInstanced === 'function' &&
      typeof core.vertexAttribDivisor === 'function'
    ) {
      return {
        vertexAttribDivisor: (index, divisor) =>
          core.vertexAttribDivisor!(index, divisor),
        drawElementsInstanced: (mode, count, type, offset, instances) =>
          core.drawElementsInstanced!(mode, count, type, offset, instances),
      };
    }
    const ext = gl.getExtension('ANGLE_instanced_arrays') as {
      vertexAttribDivisorANGLE(index: number, divisor: number): void;
      drawElementsInstancedANGLE(
        mode: number,
        count: number,
        type: number,
        offset: number,
        primcount: number,
      ): void;
    } | null;
    if (!ext) {
      return null;
    }
    return {
      vertexAttribDivisor: (index, divisor) => ext.vertexAttribDivisorANGLE(index, divisor),
      drawElementsInstanced: (mode, count, type, offset, instances) =>
        ext.drawElementsInstancedANGLE(mode, count, type, offset, instances),
    };
  } catch {
    return null;
  }
}

/**
 * Move a world matrix into the camera's frame.
 *
 * This is the same arithmetic `setVehicleModel` has always used: the view is
 * three rows of four numbers (row-major 3 x 4), and the translation is measured
 * from the eye so the GPU only adds small numbers. A `null` view copies the
 * matrix unchanged, which is the absolute-matrix fallback.
 */
export function cameraRelativeModel(
  model: ArrayLike<number>,
  view: ArrayLike<number> | null,
  out: Float32Array = new Float32Array(16),
): Float32Array {
  if (!view) {
    for (let index = 0; index < 16; index += 1) {
      out[index] = model[index] ?? (index % 5 === 0 ? 1 : 0);
    }
    return out;
  }
  for (let column = 0; column < 3; column += 1) {
    const x = model[column * 4];
    const y = model[column * 4 + 1];
    const z = model[column * 4 + 2];
    out[column * 4] = view[0] * x + view[1] * y + view[2] * z;
    out[column * 4 + 1] = view[4] * x + view[5] * y + view[6] * z;
    out[column * 4 + 2] = view[8] * x + view[9] * y + view[10] * z;
    out[column * 4 + 3] = 0;
  }
  const x = model[12];
  const y = model[13];
  const z = model[14];
  out[12] = view[0] * x + view[1] * y + view[2] * z + view[3];
  out[13] = view[4] * x + view[5] * y + view[6] * z + view[7];
  out[14] = view[8] * x + view[9] * y + view[10] * z + view[11];
  out[15] = 1;
  return out;
}

/**
 * A growable list of per-instance attributes.
 *
 * The layout matches the shader's three vec4 instance columns: each column is
 * one rotation column of the model matrix with its translation component in
 * `w`. The fourth column is always `(0, 0, 0, 1)` and the shader rebuilds it.
 * Colour and building shade are parallel arrays with one row per instance.
 */
export class InstanceBatch {
  matrices = new Float32Array(0);
  colors = new Float32Array(0);
  shades = new Float32Array(0);
  count = 0;
  private capacity = 0;
  private readonly scratch = new Float32Array(16);

  reset(): void {
    this.count = 0;
  }

  push(
    model: Mat4 | ArrayLike<number>,
    view: ArrayLike<number> | null,
    color: Rgb3,
    shade: Shade4 = ZERO_SHADE,
  ): number {
    if (this.count >= this.capacity) {
      this.grow(Math.max(32, this.capacity * 2));
    }
    const out = cameraRelativeModel(model, view, this.scratch);
    const m = this.count * 12;
    // Column 0 + tx, column 1 + ty, column 2 + tz.
    this.matrices[m] = out[0];
    this.matrices[m + 1] = out[1];
    this.matrices[m + 2] = out[2];
    this.matrices[m + 3] = out[12];
    this.matrices[m + 4] = out[4];
    this.matrices[m + 5] = out[5];
    this.matrices[m + 6] = out[6];
    this.matrices[m + 7] = out[13];
    this.matrices[m + 8] = out[8];
    this.matrices[m + 9] = out[9];
    this.matrices[m + 10] = out[10];
    this.matrices[m + 11] = out[14];
    const c = this.count * 3;
    this.colors[c] = color[0];
    this.colors[c + 1] = color[1];
    this.colors[c + 2] = color[2];
    const s = this.count * 4;
    this.shades[s] = shade[0];
    this.shades[s + 1] = shade[1];
    this.shades[s + 2] = shade[2];
    this.shades[s + 3] = shade[3];
    this.count += 1;
    return this.count;
  }

  matrixData(): Float32Array {
    return this.matrices.subarray(0, this.count * 12);
  }

  colorData(): Float32Array {
    return this.colors.subarray(0, this.count * 3);
  }

  shadeData(): Float32Array {
    return this.shades.subarray(0, this.count * 4);
  }

  private grow(next: number): void {
    const matrices = new Float32Array(next * 12);
    matrices.set(this.matrices.subarray(0, this.count * 12));
    this.matrices = matrices;
    const colors = new Float32Array(next * 3);
    colors.set(this.colors.subarray(0, this.count * 3));
    this.colors = colors;
    const shades = new Float32Array(next * 4);
    shades.set(this.shades.subarray(0, this.count * 4));
    this.shades = shades;
    this.capacity = next;
  }
}

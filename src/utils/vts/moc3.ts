// Cubism 3.00 stores each field as a separate array. Offsets are absolute bytes,
// but starts inside the position and UV arrays count floats, not XY pairs.
export interface Parameter {
  id: string;
  keys: number[];
  initial: number;
}

interface KeyedGeometry {
  id: string;
  parent: number;
  axes: Parameter[];
  frames: Float32Array[];
}

export interface ArtMesh extends KeyedGeometry {
  texture: number;
  uv: Float32Array;
  indices: number[];
  opacity: number[];
  /** Optional per-keyform draw orders (defaults to static base order `100 + index`). */
  drawOrder?: number[];
  /** Live2D Cubism blend mode (normal = 0x04, additive/加算 = 0x05, multiply/乘算 = 0x06). */
  blendMode?: 'normal' | 'additive' | 'multiply';
  mask: number;
}

export interface Warp extends KeyedGeometry {
  rows: number;
  columns: number;
}

export interface RuntimeRig {
  width: number;
  height: number;
  meshes: ArtMesh[];
  warps: Warp[];
  parameters: Parameter[];
}

function ids(names: string[]) {
  const bytes = new Uint8Array(names.length * 64);
  const encoder = new TextEncoder();
  names.forEach((name, i) => {
    const encoded = encoder.encode(name);
    if (encoded.length > 63) throw new Error(`MOC3 identifier too long: ${name}`);
    bytes.set(encoded, i * 64);
  });
  return bytes;
}

function starts(lengths: number[]) {
  let offset = 0;
  return lengths.map((length) => {
    const start = offset;
    offset += length;
    return start;
  });
}

const align = (n: number) => Math.ceil(n / 64) * 64;
const integers = (values: number[]) => new Int32Array(values);
const floats = (values: number[]) => new Float32Array(values);
const repeat = (count: number, value: number) => new Int32Array(count).fill(value);
const sequence = (count: number, start = 0) => Int32Array.from({ length: count }, (_, i) => i + start);
const emptySections = (count: number) => Array.from({ length: count }, () => new Uint8Array(0));
const runtime = (count: number) => new Uint8Array(count * 8);

export function writeMoc3({ width, height, parameters, meshes, warps }: RuntimeRig) {
  const n = meshes.length;
  const w = warps.length;
  const p = parameters.length;
  const drawOrders = meshes.map((_, i) => 100 + i);
  const meshFrames = meshes.flatMap((mesh) => mesh.frames);
  const warpFrames = warps.flatMap((warp) => warp.frames);
  const frames = meshFrames.concat(warpFrames);
  // Native Core uses an eight-vertex SIMD stride, including between keyforms.
  const strides = frames.map((frame) => align(frame.byteLength) / 4);
  const offsets = starts(strides);
  const positions = new Float32Array(strides.reduce((sum, size) => sum + size, 0));
  frames.forEach((frame, i) => positions.set(frame, offsets[i]));

  const geometry: KeyedGeometry[] = [...meshes, ...warps];
  const bindingSizes = [...repeat(n, 0), ...geometry.map((item) => item.axes.length)];
  const bindings = geometry.flatMap((item) => item.axes.map((axis) => parameters.indexOf(axis)));
  const keyCounts = parameters.map((axis) => axis.keys.length);
  const keys = parameters.flatMap((axis) => axis.keys);
  const uv = meshes.flatMap((mesh) => Array.from(mesh.uv));
  const indices = meshes.flatMap((mesh) => mesh.indices);
  const maskCounts = meshes.map((mesh) => Number(mesh.mask >= 0));
  const masks = meshes.filter((mesh) => mesh.mask >= 0).map((mesh) => mesh.mask);

  const counts = [
    n, w, w, 0, n, p, n, warpFrames.length, 0, meshFrames.length, positions.length,
    bindings.length, bindingSizes.length, p, keys.length, uv.length, indices.length,
    masks.length, 1, n, 0, 0, 0,
  ];
  const canvas = floats([Math.max(width, height) / 2, width / 2, height / 2, width, height, 0]);
  const meshDrawOrders = meshes.flatMap((mesh, i) => mesh.drawOrder ?? mesh.frames.map(() => drawOrders[i]));
  const maxDrawOrder = Math.max(1000, 100 + n, ...meshDrawOrders);
  const sections: ArrayBufferView[] = [
    integers(counts), canvas,
    // One part per drawable. Parts have a single static keyform.
    runtime(n), ids(meshes.map((mesh) => `Part${mesh.id}`)), sequence(n), sequence(n),
    repeat(n, 1), repeat(n, 1), repeat(n, 1), repeat(n, -1),
    // Deformers and their warp grids.
    runtime(w), ids(warps.map((warp) => warp.id)), sequence(w, 2 * n), repeat(w, 1),
    repeat(w, 1), repeat(w, -1), integers(warps.map((warp) => warp.parent)), repeat(w, 0), sequence(w),
    sequence(w, 2 * n), integers(starts(warps.map((warp) => warp.frames.length))),
    integers(warps.map((warp) => warp.frames.length)),
    integers(warps.map((warp) => (warp.rows + 1) * (warp.columns + 1))),
    integers(warps.map((warp) => warp.rows)), integers(warps.map((warp) => warp.columns)),
    // Rotation deformers.
    ...emptySections(4),
    // Art meshes. The drawable flags are single bytes, with double-sided rendering at bit 2.
    runtime(n), runtime(n), runtime(n), runtime(n), ids(meshes.map((mesh) => `ArtMesh${mesh.id}`)),
    sequence(n, n), integers(starts(meshes.map((mesh) => mesh.frames.length))),
    integers(meshes.map((mesh) => mesh.frames.length)), repeat(n, 1), repeat(n, 1), sequence(n),
    integers(meshes.map((mesh) => mesh.parent)), integers(meshes.map((mesh) => mesh.texture)),
    Uint8Array.from(meshes, (mesh) => 4 | (mesh.blendMode === 'multiply' ? 2 : mesh.blendMode === 'additive' ? 1 : 0)),
    integers(meshes.map((mesh) => mesh.uv.length / 2)),
    integers(starts(meshes.map((mesh) => mesh.uv.length))),
    integers(starts(meshes.map((mesh) => mesh.indices.length))),
    integers(meshes.map((mesh) => mesh.indices.length)), integers(starts(maskCounts)), integers(maskCounts),
    // Parameters, part keyforms and warp keyforms.
    runtime(p), ids(parameters.map((axis) => axis.id)), floats(parameters.map((axis) => axis.keys.at(-1)!)),
    floats(parameters.map((axis) => axis.keys[0])), floats(parameters.map((axis) => axis.initial)),
    repeat(p, 0), repeat(p, 4), sequence(p), repeat(p, 1), floats(drawOrders),
    new Float32Array(warpFrames.length).fill(1), integers(offsets.slice(meshFrames.length)),
    ...emptySections(7), // Rotation keyforms.
    floats(meshes.flatMap((mesh) => mesh.opacity)),
    floats(meshDrawOrders),
    integers(offsets.slice(0, meshFrames.length)), positions,
    // Parameter bindings, control points, topology and clipping masks.
    integers(bindings), integers(starts(bindingSizes)), integers(bindingSizes),
    integers(starts(keyCounts)), integers(keyCounts), floats(keys), floats(uv), new Int16Array(indices), integers(masks),
    // Root draw order group and its objects.
    integers([0]), integers([n]), integers([n]), integers([maxDrawOrder]), integers([0]),
    repeat(n, 0), sequence(n), repeat(n, -1),
    ...emptySections(12), // Glue, glue info and glue keyforms.
  ];

  // Reserve the runtime address map behind the header and the section pointer table.
  const dataStart = 0x7c0;
  const length = sections.reduce((total, section) => total + align(section.byteLength), dataStart);
  const output = new Uint8Array(length);
  output.set([0x4d, 0x4f, 0x43, 0x33, 1, 0]); // MOC3, version 3.00, little endian
  const pointers = new DataView(output.buffer);
  let cursor = dataStart;
  sections.forEach((section, i) => {
    pointers.setUint32(64 + i * 4, cursor, true);
    output.set(new Uint8Array(section.buffer, section.byteOffset, section.byteLength), cursor);
    cursor += align(section.byteLength);
  });
  return output;
}

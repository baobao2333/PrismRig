import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { PNG } from 'pngjs';
import { convertRigToCubismPackage } from '../scripts/layers-to-cubism.js';
import type { CubismPartSource } from '../src/utils/cubismBuilder.js';
import { normalizeLandmarks } from '../src/utils/rigArchive.js';
import { packAtlas, visibleLayers } from '../src/utils/vts/atlas.js';
import { writeMoc3 } from '../src/utils/vts/moc3.js';
import { buildVtsPackage } from '../src/utils/vts/package.js';
import { defringePartRgba, repairDecomposedParts } from '../src/utils/vts/repair.js';
import { buildRuntimeRig } from '../src/utils/vts/rig.js';
import { ThinPlateSpline2D, computeHairLockDepth, extractHeadContour } from '../src/utils/vts/tps.js';

test('the CLI converts a legacy layer bundle into a self-contained animated model', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'koma-vts-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const archive = new JSZip();
  const roles = ['body', 'head_base', 'eye_l', 'eye_r', 'eye_closed', 'mouth', 'mouth_open', 'front_hair', 'back_hair'];
  const parts = roles.map((role) => ({ role, file: role + '.png', visible: role !== 'back_hair' }));
  const layer = new PNG({ width: 16, height: 24 });
  layer.data.fill(255);
  for (const part of parts) archive.file(part.file, PNG.sync.write(layer));
  archive.file('rig.model.json', JSON.stringify({ name: 'Test', parts }));
  const input = path.join(dir, 'parts.zip');
  const output = path.join(dir, 'runtime.zip');
  await writeFile(input, await archive.generateAsync({ type: 'nodebuffer' }));
  const result = await convertRigToCubismPackage(input, output, 'Avatar', 'runtime');
  assert.equal(result.layerCount, 9); // One hidden layer and two independent closed eyelids.

  const zip = await JSZip.loadAsync(await readFile(output), { checkCRC32: true });
  const folder = zip.folder('Avatar')!;
  const json = async (name: string) => JSON.parse(await folder.file(name)!.async('string'));
  const model = await json('Avatar.model3.json');
  const refs = model.FileReferences;
  const display = await json(refs.DisplayInfo);
  assert.deepEqual(model.Groups.map((group: { Ids: string[] }) => group.Ids), [
    ['ParamEyeLOpen', 'ParamEyeROpen'], ['ParamMouthOpenY'],
  ]);
  const atlas = PNG.sync.read(await folder.file(refs.Textures[0])!.async('nodebuffer'));
  assert.equal(atlas.width, 512);
  assert.equal(atlas.data[(4 * atlas.width + 4) * 4 + 3], 255);
  const physics = await json(refs.Physics);
  assert.equal(physics.Meta.PhysicsSettingCount, 1);
  assert.equal(physics.Meta.TotalInputCount, physics.PhysicsSettings[0].Input.length);
  assert.equal(physics.PhysicsSettings[0].Output[0].Destination.Id, 'ParamHairFront');

  // Read the Cubism 3.00 section table independently of the writer.
  const moc = await folder.file(refs.Moc)!.async('nodebuffer');
  assert.equal(moc.toString('ascii', 0, 4), 'MOC3');
  assert.equal(moc[4], 1);
  const section = (index: number) => moc.readUInt32LE(64 + index * 4);
  assert.equal(moc.readUInt32LE(section(0) + 4 * 4), result.layerCount);
  assert.equal(moc.readUInt32LE(section(0) + 5 * 4), display.Parameters.length);
  assert.equal(moc.readFloatLE(section(1) + 12), 16);
  assert.equal(moc.readFloatLE(section(1) + 16), 24);
  for (const [i, param] of display.Parameters.entries()) {
    const start = section(50) + i * 64;
    assert.equal(moc.toString('ascii', start, moc.indexOf(0, start)), param.Id);
  }
});

test('a body-only model omits unavailable tracking groups and physics, and rejects empty artwork', async () => {
  const body: CubismPartSource = {
    id: 'body', name: 'Body', role: 'body', zIndex: 1, rgba: new Uint8ClampedArray([1, 2, 3, 255]),
  };
  const input = { name: '身体', width: 1, height: 1, parts: [body] };
  const encode = async (data: Uint8ClampedArray, size: number) => {
    const png = new PNG({ width: size, height: size });
    png.data = Buffer.from(data);
    return PNG.sync.write(png);
  };
  const { zip, modelId } = await buildVtsPackage(input, encode);
  const model = JSON.parse(await zip.file(`${modelId}/${modelId}.model3.json`)!.async('string'));
  assert.deepEqual(model.Groups, []);
  assert.equal(model.FileReferences.Physics, undefined);
  body.rgba.fill(0);
  await assert.rejects(buildVtsPackage(input, encode), /图层/);
});

test('large layers span atlas pages without changing draw order', () => {
  const part: CubismPartSource = { id: 'a', name: 'A', role: 'custom', zIndex: 0, rgba: new Uint8ClampedArray() };
  const layer = { part, left: 0, top: 0, right: 3000, bottom: 3200, detached: false };
  const { size, pages, tiles } = packAtlas([layer, { ...layer, bottom: 3800 }]);
  assert.equal(size, 4096);
  assert.equal(pages, 2);
  assert.deepEqual(tiles.map((tile) => tile.page), [1, 0]);
});

test('multi-angle ±60° rig creates 5-depth counter-parallax, dynamic drawOrder, and opaque-preserving crossfade', () => {
  const width = 64;
  const height = 96;
  const solid = () => {
    const rgba = new Uint8ClampedArray(width * height * 4);
    rgba.fill(255);
    return rgba;
  };
  const parts: CubismPartSource[] = [
    { id: 'back', name: 'Back', role: 'back_hair', zIndex: 10, rgba: solid(), view: 'front' },
    { id: 'twin_l', name: 'TwinL', role: 'twin_tail_l', zIndex: 15, rgba: solid(), view: 'front' },
    { id: 'twin_r', name: 'TwinR', role: 'twin_tail_r', zIndex: 16, rgba: solid(), view: 'front' },
    { id: 'body', name: 'Body', role: 'body', zIndex: 25, rgba: solid(), view: 'front' },
    { id: 'head', name: 'Head', role: 'head_base', zIndex: 40, rgba: solid(), view: 'front' },
    { id: 'eye_l', name: 'EyeL', role: 'eye_l', zIndex: 50, rgba: solid(), view: 'front' },
    { id: 'front', name: 'Front', role: 'front_hair', zIndex: 70, rgba: solid(), view: 'front' },
    { id: 'back_l', name: 'BackL', role: 'back_hair', zIndex: 10, rgba: solid(), view: 'left' },
    { id: 'head_l', name: 'HeadL', role: 'head_base', zIndex: 40, rgba: solid(), view: 'left' },
    { id: 'eye_l_left', name: 'EyeLeft', role: 'eye_l', zIndex: 50, rgba: solid(), view: 'left' },
    { id: 'front_l', name: 'FrontL', role: 'front_hair', zIndex: 70, rgba: solid(), view: 'left' },
    { id: 'back_r', name: 'BackR', role: 'back_hair', zIndex: 10, rgba: solid(), view: 'right' },
    { id: 'head_r', name: 'HeadR', role: 'head_base', zIndex: 40, rgba: solid(), view: 'right' },
    { id: 'eye_r_right', name: 'EyeRight', role: 'eye_r', zIndex: 50, rgba: solid(), view: 'right' },
    { id: 'front_r', name: 'FrontR', role: 'front_hair', zIndex: 70, rgba: solid(), view: 'right' },
  ];
  const lm = normalizeLandmarks(undefined);
  const layers = visibleLayers({ name: 'Multi60', width, height, landmarks: lm, parts, maxYawDeg: 60 }, lm);
  const { tiles, size } = packAtlas(layers);
  const rig = buildRuntimeRig(width, height, lm, tiles, size, { maxYawDeg: 60 });

  // Verify ParamAngleX spans [-60, 60]
  const angleX = rig.parameters.find((p) => p.id === 'ParamAngleX')!;
  assert.equal(angleX.keys[0], -60);
  assert.equal(angleX.keys.at(-1), 60);

  // Verify true 3D opposite depth parallax: at +AngleX (AngleY=0), WarpDepthBack shifts left while WarpDepthFront shifts right
  const backWarp = rig.warps.find((w) => w.id === 'WarpDepthBack')!;
  const frontWarp = rig.warps.find((w) => w.id === 'WarpDepthFront')!;
  const midYOffset = angleX.keys.length; // AngleY=0 row (index 1 * angleX.keys.length)
  const zeroIdx = midYOffset + angleX.keys.indexOf(0);
  const posIdx = midYOffset + angleX.keys.indexOf(31);
  // Sample center-head vertex (u=0.5, v~0.25)
  const sampleCenter = (w: typeof backWarp, frameIdx: number) => {
    const col = Math.floor(w.columns / 2);
    const row = Math.floor(w.rows * 0.25);
    return w.frames[frameIdx][(row * (w.columns + 1) + col) * 2];
  };
  assert.ok(sampleCenter(backWarp, posIdx) < sampleCenter(backWarp, zeroIdx), 'back hair must counter-shift left on right yaw');
  assert.ok(sampleCenter(frontWarp, posIdx) > sampleCenter(frontWarp, zeroIdx), 'front hair must shift right on right yaw');

  // Verify dynamic per-keyform drawOrder on twin_tail_l (tucks behind back_hair when turning left <= -31°)
  const twinL = rig.meshes.find((m) => m.id.includes('twin_tail_l'))!;
  assert.ok(twinL.drawOrder && twinL.drawOrder.length === twinL.frames.length);
  const minTwinOrder = Math.min(...twinL.drawOrder);
  const maxTwinOrder = Math.max(...twinL.drawOrder);
  assert.ok(minTwinOrder < 100 && maxTwinOrder >= 100, 'far twin-tail must dynamically drop behind back_hair');

  // Verify opaque-preserving crossfade at ±35° midpoint (combined alpha > 0.9)
  const headFront = rig.meshes.find((m) => m.id.endsWith('_head_base'))!;
  const headLeft = rig.meshes.find((m) => m.id.endsWith('_head_base_left'))!;
  const midLeftKey = angleX.keys.indexOf(-35);
  const aFront = headFront.opacity[midLeftKey];
  const aLeft = headLeft.opacity[midLeftKey];
  const combinedAlpha = 1 - (1 - aFront) * (1 - aLeft);
  assert.ok(combinedAlpha > 0.9, `expected solid crossfade (>0.9), got ${combinedAlpha}`);
  assert.equal(headLeft.opacity[angleX.keys.indexOf(-60)], 1);
  assert.equal(headFront.opacity[angleX.keys.indexOf(-60)], 0);

  // Verify MOC3 binary encodes [-60, 60] min/max for ParamAngleX
  const moc = Buffer.from(writeMoc3(rig));
  assert.equal(moc.toString('ascii', 0, 4), 'MOC3');
  const section = (index: number) => moc.readUInt32LE(64 + index * 4);
  assert.equal(moc.readFloatLE(section(51)), 60); // ParamAngleX max
  assert.equal(moc.readFloatLE(section(52)), -60); // ParamAngleX min
});

test('continuous ±60° 3D spherical head-proxy rig has 9 dense monotonic keyforms, head clipping, and zero crossfade jumps', () => {
  const width = 64;
  const height = 96;
  const solid = () => {
    const rgba = new Uint8ClampedArray(width * height * 4);
    rgba.fill(255);
    return rgba;
  };
  const parts: CubismPartSource[] = [
    { id: 'part_back_hair_ear_l', name: 'EarL', role: 'custom', zIndex: 8, rgba: solid() },
    { id: 'part_back_hair_ear_r', name: 'EarR', role: 'custom', zIndex: 9, rgba: solid() },
    { id: 'part_back_hair', name: 'Back', role: 'back_hair', zIndex: 10, rgba: solid() },
    { id: 'part_twin_tail_l', name: 'TwinL', role: 'twin_tail_l', zIndex: 15, rgba: solid() },
    { id: 'part_twin_tail_r', name: 'TwinR', role: 'twin_tail_r', zIndex: 16, rgba: solid() },
    { id: 'part_body', name: 'Body', role: 'body', zIndex: 25, rgba: solid() },
    { id: 'part_head_base', name: 'Head', role: 'head_base', zIndex: 40, rgba: solid() },
    { id: 'part_eye_l', name: 'EyeL', role: 'eye_l', zIndex: 50, rgba: solid() },
    { id: 'part_eye_r', name: 'EyeR', role: 'eye_r', zIndex: 51, rgba: solid() },
    { id: 'part_nose_3d_l', name: 'NoseL', role: 'custom', zIndex: 55, rgba: solid() },
    { id: 'part_mouth', name: 'Mouth', role: 'mouth', zIndex: 56, rgba: solid() },
    { id: 'part_front_hair', name: 'Front', role: 'front_hair', zIndex: 70, rgba: solid() },
  ];
  const lm = normalizeLandmarks(undefined);
  const layers = visibleLayers({ name: 'Continuous60', width, height, landmarks: lm, parts, maxYawDeg: 60 }, lm);
  const { tiles, size } = packAtlas(layers);
  const rig = buildRuntimeRig(width, height, lm, tiles, size, { maxYawDeg: 60 });

  // 9 dense continuous keyforms [-60, -45, -30, -15, 0, 15, 30, 45, 60]
  const angleX = rig.parameters.find((p) => p.id === 'ParamAngleX')!;
  assert.deepEqual(angleX.keys, [-60, -45, -30, -15, 0, 15, 30, 45, 60]);

  // Head base stays 100% solid across all angles (no crossfade switch!)
  const headIdx = rig.meshes.findIndex((m) => m.id.includes('_head_base'));
  assert.ok(headIdx >= 0);
  assert.ok(rig.meshes[headIdx].opacity.every((a) => a === 1));

  // Eyes and mouth clip cleanly to head_base silhouette at ±60°
  const eyeL = rig.meshes.find((m) => m.id.includes('_eye_l'))!;
  const mouth = rig.meshes.find((m) => m.id.includes('_mouth'))!;
  assert.equal(eyeL.mask, headIdx);
  assert.equal(mouth.mask, headIdx);

  // Monotonic spherical projection: WarpDepthFace never folds backward along X even at +60°!
  const faceWarp = rig.warps.find((w) => w.id === 'WarpDepthFace')!;
  const midYOffset = angleX.keys.length; // AngleY=0 row
  const frame60 = faceWarp.frames[midYOffset + angleX.keys.indexOf(60)];
  const midRow = Math.floor(faceWarp.rows * 0.28);
  for (let col = 1; col <= faceWarp.columns; col++) {
    const xPrev = frame60[(midRow * (faceWarp.columns + 1) + (col - 1)) * 2];
    const xCurr = frame60[(midRow * (faceWarp.columns + 1) + col) * 2];
    assert.ok(xCurr > xPrev, `expected monotonic X at +60° (col ${col}: ${xPrev} -> ${xCurr})`);
  }

  // Independent 3D bunny ear warps exist and swap drawOrder on left/right turns
  assert.ok(rig.warps.some((w) => w.id === 'WarpBunnyEarL'));
  assert.ok(rig.warps.some((w) => w.id === 'WarpBunnyEarR'));
  const earL = rig.meshes.find((m) => m.id.includes('bunny_ear_l'))!;
  assert.ok(earL.drawOrder && Math.min(...earL.drawOrder) < 100);
});

test('ThinPlateSpline2D accurately maps control points and interpolates smoothly in between', () => {
  const from: Array<[number, number]> = [
    [-1, -1],
    [1, -1],
    [1, 1],
    [-1, 1],
    [0, 0],
  ];
  const to: Array<[number, number]> = [
    [-1.05, -0.95],
    [0.85, -1.0],
    [0.9, 1.05],
    [-1.0, 1.0],
    [0.25, -0.05],
  ];
  const tps = new ThinPlateSpline2D(from, to, 1e-4);

  for (let i = 0; i < from.length; i++) {
    const [mx, my] = tps.map(from[i][0], from[i][1]);
    assert.ok(Math.abs(mx - to[i][0]) < 1e-3, `control ${i} X mismatch: ${mx} vs ${to[i][0]}`);
    assert.ok(Math.abs(my - to[i][1]) < 1e-3, `control ${i} Y mismatch: ${my} vs ${to[i][1]}`);
  }

  // Smooth monotonicity along horizontal midline y = 0
  let prevX = -Infinity;
  for (let s = -1; s <= 1.0001; s += 0.1) {
    const [mx, my] = tps.map(s, 0);
    assert.ok(Number.isFinite(mx) && Number.isFinite(my));
    assert.ok(mx > prevX, `TPS non-monotonic at s=${s}: ${prevX} -> ${mx}`);
    prevX = mx;
  }
});

test('defringePartRgba removes white semi-transparent halo pixels around an opaque pink region while preserving alpha', () => {
  const width = 16;
  const height = 16;
  const rgba = new Uint8ClampedArray(width * height * 4);
  const setPx = (x: number, y: number, r: number, g: number, b: number, a: number) => {
    const idx = (y * width + x) * 4;
    rgba[idx] = r;
    rgba[idx + 1] = g;
    rgba[idx + 2] = b;
    rgba[idx + 3] = a;
  };

  // Opaque pink core (6..9, 6..9)
  for (let y = 6; y <= 9; y++) {
    for (let x = 6; x <= 9; x++) {
      setPx(x, y, 240, 140, 185, 255);
    }
  }
  // White semi-transparent fringe ring right outside the pink core
  setPx(5, 7, 255, 255, 255, 110);
  setPx(10, 7, 252, 250, 255, 64);
  setPx(7, 4, 255, 255, 255, 145); // 2px away from pink core

  const origCopy = new Uint8ClampedArray(rgba);
  const repaired = defringePartRgba(rgba, width, height);

  // Must not mutate input buffer
  assert.deepEqual(rgba, origCopy);

  // Halo pixels must adopt the pink core RGB while preserving original alpha verbatim
  for (const [x, y, expectedAlpha] of [
    [5, 7, 110],
    [10, 7, 64],
    [7, 4, 145],
  ] as const) {
    const idx = (y * width + x) * 4;
    assert.equal(repaired[idx], 240);
    assert.equal(repaired[idx + 1], 140);
    assert.equal(repaired[idx + 2], 185);
    assert.equal(repaired[idx + 3], expectedAlpha);
  }

  // Opaque core pixels remain untouched
  const coreIdx = (7 * width + 7) * 4;
  assert.equal(repaired[coreIdx], 240);
  assert.equal(repaired[coreIdx + 1], 140);
  assert.equal(repaired[coreIdx + 2], 185);
  assert.equal(repaired[coreIdx + 3], 255);

  // repairDecomposedParts skips tiny fixtures (<128px)
  const tinyPart: CubismPartSource = { id: 'hair', name: 'Hair', role: 'front_hair', zIndex: 70, rgba };
  const skipped = repairDecomposedParts([tinyPart], width, height);
  assert.equal(skipped[0].rgba, rgba);
});

test('continuous ±45° rig creates independent WarpEyeL, WarpEyeR, WarpMouth with affine-clean geometry and TPS head contour', () => {
  const width = 160;
  const height = 200;
  const lm = normalizeLandmarks(undefined);

  const makeOval = (cxNorm: number, cyNorm: number, rxNorm: number, ryNorm: number) => {
    const rgba = new Uint8ClampedArray(width * height * 4);
    const cx = cxNorm * width;
    const cy = cyNorm * height;
    const rx = rxNorm * width;
    const ry = ryNorm * height;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const dx = (x - cx) / rx;
        const dy = (y - cy) / ry;
        if (dx * dx + dy * dy <= 1) {
          const i = (y * width + x) * 4;
          rgba[i] = 245;
          rgba[i + 1] = 210;
          rgba[i + 2] = 205;
          rgba[i + 3] = 255;
        }
      }
    }
    return rgba;
  };

  const headRgba = makeOval(lm.headCenter.x, lm.headCenter.y, lm.faceRadius.rx * 1.15, lm.faceRadius.ry * 1.25);
  const frontHairRgba = makeOval(lm.headCenter.x, lm.headCenter.y - lm.faceRadius.ry * 0.45, lm.faceRadius.rx * 1.35, lm.faceRadius.ry * 0.95);
  const contour = extractHeadContour(headRgba, width, height, 24);
  assert.equal(contour.length, 24);
  // Chin is at index 0 (max Y) and moves toward +X first
  const maxY = Math.max(...contour.map((p) => p[1]));
  assert.ok(contour[0][1] >= maxY - 0.015, 'contour[0] must start at chin (max Y)');
  assert.ok(contour[2][0] > contour[0][0], 'contour must travel toward +X first from chin');

  const lockDepth = computeHairLockDepth(frontHairRgba, width, height, 24);
  assert.equal(lockDepth.valid, true);
  assert.ok(lockDepth.at(lm.headCenter.x, lm.headCenter.y - lm.faceRadius.ry * 1.3) < 0.15);
  assert.ok(lockDepth.at(lm.headCenter.x, lm.headCenter.y + lm.faceRadius.ry * 0.4) > 0.85);

  const parts: CubismPartSource[] = [
    { id: 'back', name: 'Back', role: 'back_hair', zIndex: 10, rgba: makeOval(lm.headCenter.x, lm.headCenter.y, 0.2, 0.25) },
    { id: 'body', name: 'Body', role: 'body', zIndex: 25, rgba: makeOval(0.5, 0.7, 0.2, 0.25) },
    { id: 'head', name: 'Head', role: 'head_base', zIndex: 40, rgba: headRgba },
    { id: 'eye_l', name: 'EyeL', role: 'eye_l', zIndex: 50, rgba: makeOval(lm.leftEye.x, lm.leftEye.y, 0.04, 0.025) },
    { id: 'eye_r', name: 'EyeR', role: 'eye_r', zIndex: 51, rgba: makeOval(lm.rightEye.x, lm.rightEye.y, 0.04, 0.025) },
    { id: 'eye_closed', name: 'Closed', role: 'eye_closed', zIndex: 54, rgba: makeOval(lm.headCenter.x, lm.leftEye.y, 0.12, 0.02) },
    { id: 'mouth', name: 'Mouth', role: 'mouth', zIndex: 56, rgba: makeOval(lm.mouth.x, lm.mouth.y, 0.03, 0.015) },
    { id: 'brows', name: 'Brows', role: 'eyebrows', zIndex: 58, rgba: makeOval(lm.headCenter.x, lm.leftBrow.y, 0.12, 0.015) },
    { id: 'front', name: 'Front', role: 'front_hair', zIndex: 70, rgba: frontHairRgba },
  ];

  const layers = visibleLayers({ name: 'Volumetric45', width, height, landmarks: lm, parts, maxYawDeg: 45 }, lm);
  const { tiles, size } = packAtlas(layers);
  const rig = buildRuntimeRig(width, height, lm, tiles, size, { maxYawDeg: 45 });

  const warpEyeLIdx = rig.warps.findIndex((w) => w.id === 'WarpEyeL');
  const warpEyeRIdx = rig.warps.findIndex((w) => w.id === 'WarpEyeR');
  const warpMouthIdx = rig.warps.findIndex((w) => w.id === 'WarpMouth');
  assert.ok(warpEyeLIdx >= 0 && warpEyeRIdx >= 0 && warpMouthIdx >= 0);

  // Verify independent warp parenting for eyes, closed lids, brows, and mouth
  assert.equal(rig.meshes.find((m) => m.id.includes('_eye_l'))!.parent, warpEyeLIdx);
  assert.equal(rig.meshes.find((m) => m.id.includes('_eye_r'))!.parent, warpEyeRIdx);
  assert.equal(rig.meshes.find((m) => m.id.includes('_eye_closedR'))!.parent, warpEyeLIdx);
  assert.equal(rig.meshes.find((m) => m.id.includes('_eye_closedL'))!.parent, warpEyeRIdx);
  assert.equal(rig.meshes.find((m) => m.id.includes('_eyebrowsR'))!.parent, warpEyeLIdx);
  assert.equal(rig.meshes.find((m) => m.id.includes('_eyebrowsL'))!.parent, warpEyeRIdx);
  assert.equal(rig.meshes.find((m) => m.id.includes('_mouth'))!.parent, warpMouthIdx);

  // Verify WarpEyeL, WarpEyeR, WarpMouth are strictly affine (constant step dx/dy, monotonic, non-folded) at all poses
  for (const wIdx of [warpEyeLIdx, warpEyeRIdx, warpMouthIdx]) {
    const warp = rig.warps[wIdx];
    const stride = warp.columns + 1;
    for (let fi = 0; fi < warp.frames.length; fi++) {
      const f = warp.frames[fi];
      const baseDx = f[2] - f[0];
      const baseDy = f[stride * 2 + 1] - f[1];
      assert.ok(baseDx > 0, `${warp.id} frame ${fi} must stay monotonic in X`);
      assert.ok(baseDy > 0, `${warp.id} frame ${fi} must stay monotonic in Y`);
      for (let r = 0; r < warp.rows; r++) {
        for (let c = 0; c < warp.columns; c++) {
          const i00 = (r * stride + c) * 2;
          const i10 = (r * stride + c + 1) * 2;
          const i01 = ((r + 1) * stride + c) * 2;
          const dxX = f[i10] - f[i00];
          const dxY = f[i10 + 1] - f[i00 + 1];
          const dyX = f[i01] - f[i00];
          const dyY = f[i01 + 1] - f[i00 + 1];
          // Positive 2D cell area (non-folded) & exact affine linearity across cells
          const area = dxX * dyY - dxY * dyX;
          assert.ok(area > 0, `${warp.id} frame ${fi} cell (${c},${r}) folded (area=${area})`);
          assert.ok(Math.abs(dxX - baseDx) < 1e-5, `${warp.id} must be pure affine along X`);
          assert.ok(Math.abs(dyY - baseDy) < 1e-5, `${warp.id} must be pure affine along Y`);
        }
      }
    }
  }
});
